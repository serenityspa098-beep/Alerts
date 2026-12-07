'use strict';

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const {
  Client,
  ChannelType,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  MessageFlags,
  GatewayIntentBits,
} = require('discord.js');

const CONFIG_FILE = path.join(__dirname, 'config.json');
const PENDING_FILE = path.join(__dirname, 'pending.json');

// Nothing can be scheduled further out than a day.
const MAX_DELAY_MINUTES = 60 * 24;

const TYPES = {
  war: { name: 'Clan war', emoji: '⚔️', color: 0xe03131, roleKey: 'clanWarRoleId', leads: [15, 5] },
  raid: { name: 'Raid', emoji: '🛡️', color: 0xf08c00, roleKey: 'raidRoleId', leads: [] },
  roguewar: { name: 'Rogue war', emoji: '☣️', color: 0x7c3aed, roleKey: 'rogueWarRoleId', leads: [] },
  convoy: { name: 'Convoy', emoji: '🚚', color: 0x2f9e44, roleKey: 'convoyRoleId', leads: [] },
};

const timers = new Map();

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function loadConfig(guildId) {
  return readJson(CONFIG_FILE, {})[guildId] || null;
}

function saveConfig(guildId, config) {
  const all = readJson(CONFIG_FILE, {});
  all[guildId] = config;
  writeJson(CONFIG_FILE, all);
}

function loadPending() {
  return readJson(PENDING_FILE, []);
}

function savePending(list) {
  writeJson(PENDING_FILE, list);
}

function removePending(key) {
  savePending(loadPending().filter((entry) => entry.key !== key));
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function newId() {
  return Math.random().toString(36).slice(2, 7).toUpperCase();
}

function mayAnnounce(member, config) {
  if (!member) return false;
  // member.permissions can be a PermissionsBitField, a string bitfield, or undefined
  // (depending on whether the guild/member is cached).
  try {
    if (member.permissions && typeof member.permissions.has === 'function') {
      if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    } else if (member.permissions != null) {
      const bits = BigInt(member.permissions);
      if ((bits & PermissionFlagsBits.ManageGuild) === PermissionFlagsBits.ManageGuild) return true;
    }
  } catch {
    // fall through to role check
  }
  const roles = member.roles && member.roles.cache ? member.roles.cache : (member.roles || new Map());
  const hasRole =
    typeof roles.has === 'function'
      ? roles.has(config.announcerRoleId)
      : Array.isArray(roles) && roles.includes(config.announcerRoleId);
  return Boolean(config.announcerRoleId && hasRole);
}

// "30" -> 30, "30m" -> 30, "2h" -> 120, "1h30m" -> 90
function parseDelay(input) {
  const raw = String(input || '').toLowerCase().replace(/\s+/g, '');
  if (!raw) return null;
  const match = raw.match(/^(?:(\d+)h)?(?:(\d+)m?)?$/);
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const total = hours * 60 + minutes;
  if (!Number.isFinite(total) || total <= 0) return null;
  return total;
}

function titleFor(type, target) {
  switch (type) {
    case 'war':
      return `War vs ${target}`;
    case 'roguewar':
      return `Rogue war vs ${target}`;
    case 'raid':
      return `Raid: ${target}`;
    case 'convoy':
      return `Convoy: ${target}`;
    default:
      return target;
  }
}

async function fetchTextChannel(client, channelId) {
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel && channel.isTextBased()) return channel;
  } catch (err) {
    console.error(`Could not fetch channel ${channelId}:`, err.message);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Scheduling                                                          */
/* ------------------------------------------------------------------ */

function schedulePing(client, entry) {
  const delay = entry.at - Date.now();
  if (delay <= 0) {
    removePending(entry.key);
    return;
  }

  const existing = timers.get(entry.key);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    firePing(client, entry).catch((err) => console.error('Ping failed:', err));
  }, delay);

  timers.set(entry.key, timer);
}

async function firePing(client, entry) {
  timers.delete(entry.key);

  const meta = TYPES[entry.type] || TYPES.war;
  const startSec = Math.floor(entry.startTs / 1000);

  try {
    const channel = await fetchTextChannel(client, entry.channelId);
    if (!channel) return;

    const content =
      entry.kind === 'live'
        ? `<@&${entry.roleId}> ${meta.emoji} 🚨 **${entry.title}** is LIVE — get in now.`
        : `<@&${entry.roleId}> ${meta.emoji} **${entry.title}** starts <t:${startSec}:R> — ${entry.leadMinutes} minutes to go.`;

    await channel.send({ content, allowedMentions: { roles: [entry.roleId] } });
  } finally {
    removePending(entry.key);
  }
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

const setupCommand = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Choose the alert channel and the roles to ping (admins only)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption((option) =>
    option
      .setName('channel')
      .setDescription('Where war, raid, rogue war and convoy alerts are posted')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
      .setRequired(true),
  )
  .addRoleOption((option) =>
    option.setName('clan_war_role').setDescription('Role pinged for clan wars').setRequired(true),
  )
  .addRoleOption((option) =>
    option.setName('raid_role').setDescription('Role pinged for raids').setRequired(true),
  )
  .addRoleOption((option) =>
    option.setName('rogue_war_role').setDescription('Role pinged for rogue wars').setRequired(true),
  )
  .addRoleOption((option) =>
    option.setName('convoy_role').setDescription('Role pinged for convoys').setRequired(true),
  )
  .addRoleOption((option) =>
    option
      .setName('announcer_role')
      .setDescription('Role allowed to post alerts (admins always can)')
      .setRequired(false),
  );

const warCommand = new SlashCommandBuilder()
  .setName('war')
  .setDescription('Announce an incoming clan war (pings now, at 15 and 5 minutes, and at the start)')
  .addStringOption((option) =>
    option.setName('opponent').setDescription('The clan you are fighting').setRequired(true).setMaxLength(80),
  )
  .addStringOption((option) =>
    option
      .setName('in')
      .setDescription('When it starts: 30, 30m, 2h, 1h30m')
      .setRequired(true)
      .setMaxLength(10),
  )
  .addStringOption((option) =>
    option.setName('note').setDescription('Anything members should know').setMaxLength(400),
  );

function simpleAlertCommand(name, description, targetName, targetDescription) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addStringOption((option) =>
      option
        .setName(targetName)
        .setDescription(targetDescription)
        .setRequired(true)
        .setMaxLength(80),
    )
    .addStringOption((option) =>
      option
        .setName('in')
        .setDescription('When it starts: 30, 30m, 2h, 1h30m')
        .setRequired(true)
        .setMaxLength(10),
    )
    .addStringOption((option) =>
      option.setName('note').setDescription('Anything members should know').setMaxLength(400),
    )
    .addIntegerOption((option) =>
      option
        .setName('remind')
        .setDescription('Also ping this long before the start')
        .addChoices(
          { name: '5 minutes before', value: 5 },
          { name: '10 minutes before', value: 10 },
          { name: '15 minutes before', value: 15 },
          { name: '30 minutes before', value: 30 },
          { name: '60 minutes before', value: 60 },
        ),
    );
}

const raidCommand = simpleAlertCommand(
  'raid',
  'Announce a raid',
  'name',
  'Name of the raid',
);

const rogueWarCommand = simpleAlertCommand(
  'roguewar',
  'Announce a rogue war',
  'opponent',
  'The rogue you are fighting',
);

const convoyCommand = simpleAlertCommand(
  'convoy',
  'Announce a convoy',
  'name',
  'Which convoy is up',
);

const calloffCommand = new SlashCommandBuilder()
  .setName('calloff')
  .setDescription('Cancel a scheduled ping')
  .addStringOption((option) =>
    option.setName('id').setDescription('The ID shown when the alert was posted (leave empty to list)'),
  );

const COMMANDS = [setupCommand, warCommand, raidCommand, rogueWarCommand, convoyCommand, calloffCommand];

async function registerCommands(client, guildId) {
  const body = COMMANDS.map((command) => command.toJSON());
  if (guildId) {
    await client.application.commands.set(body, guildId);
    console.log(`Slash commands registered in server ${guildId}.`);
  } else {
    await client.application.commands.set(body);
    console.log('Slash commands registered globally (the first time can take up to an hour to appear).');
  }
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

async function handleSetup(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const channel = interaction.options.getChannel('channel', true);
  const clanWarRole = interaction.options.getRole('clan_war_role', true);
  const raidRole = interaction.options.getRole('raid_role', true);
  const rogueWarRole = interaction.options.getRole('rogue_war_role', true);
  const convoyRole = interaction.options.getRole('convoy_role', true);
  const announcerRole = interaction.options.getRole('announcer_role');

  saveConfig(interaction.guildId, {
    channelId: channel.id,
    clanWarRoleId: clanWarRole.id,
    raidRoleId: raidRole.id,
    rogueWarRoleId: rogueWarRole.id,
    convoyRoleId: convoyRole.id,
    announcerRoleId: announcerRole ? announcerRole.id : null,
  });

  try {
    await registerCommands(interaction.client, interaction.guildId);
  } catch (err) {
    console.error('Could not register commands in this server:', err);
  }

  return interaction.editReply(
    [
      'Saved. Alerts will use these settings:',
      '',
      `**Channel:** <#${channel.id}>`,
      `**Clan war ping:** <@&${clanWarRole.id}>`,
      `**Raid ping:** <@&${raidRole.id}>`,
      `**Rogue war ping:** <@&${rogueWarRole.id}>`,
      `**Convoy ping:** <@&${convoyRole.id}>`,
      `**Announcers:** ${announcerRole ? `<@&${announcerRole.id}>` : 'admins only'}`,
      '',
      'Post an alert with `/war`, `/raid`, `/roguewar` or `/convoy`.',
    ].join('\n'),
  );
}

async function handleAlert(interaction, type) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const meta = TYPES[type];
  const config = loadConfig(interaction.guildId);
  if (!config) {
    return interaction.editReply('This server is not set up yet. An admin needs to run `/setup` first.');
  }
  if (!mayAnnounce(interaction.member, config)) {
    return interaction.editReply('Only admins and the announcer role can post alerts here.');
  }

  const roleId = config[meta.roleKey];
  if (!config.channelId || !roleId) {
    return interaction.editReply(`No channel or role saved for **${meta.name}**. An admin needs to run \`/setup\`.`);
  }

  const targetOption = type === 'war' || type === 'roguewar' ? 'opponent' : 'name';
  const target = interaction.options.getString(targetOption, true).trim();
  const delay = parseDelay(interaction.options.getString('in', true));
  if (!delay) {
    return interaction.editReply('I could not read that time. Use `30`, `30m`, `2h` or `1h30m`.');
  }
  if (delay > MAX_DELAY_MINUTES) {
    return interaction.editReply('That is more than 24 hours away. Use a shorter time, like `3h`.');
  }

  const note = (interaction.options.getString('note') || '').trim();
  const extraRemind = interaction.options.getInteger('remind') || 0;

  const startTs = Date.now() + delay * 60 * 1000;
  const startSec = Math.floor(startTs / 1000);
  const title = titleFor(type, target);

  const channel = await fetchTextChannel(interaction.client, config.channelId);
  if (!channel) {
    return interaction.editReply('I cannot post in the alert channel anymore. An admin needs to run `/setup`.');
  }

  const embed = new EmbedBuilder()
    .setColor(meta.color)
    .setTitle(`${meta.emoji} ${title}`)
    .addFields(
      { name: 'Starts', value: `<t:${startSec}:F> (<t:${startSec}:R>)` },
      { name: 'Called by', value: `<@${interaction.user.id}>` },
    )
    .setTimestamp();
  if (note) embed.setDescription(note);

  let announcement;
  try {
    announcement = await channel.send({
      content: `<@&${roleId}> ${meta.emoji} **${title}** — starts <t:${startSec}:R>`,
      embeds: [embed],
      allowedMentions: { roles: [roleId] },
    });
  } catch (err) {
    console.error('Could not post the alert:', err);
    return interaction.editReply('Discord would not let me post there. Check my permissions in that channel.');
  }

  // Clan wars get the fixed 15/5/live sequence. The rest get nothing extra
  // unless a reminder was asked for.
  const leads = type === 'war' ? meta.leads.slice() : [];
  if (extraRemind > 0 && !leads.includes(extraRemind)) leads.push(extraRemind);

  const groupId = newId();
  const scheduled = [];
  const pending = loadPending();

  for (const lead of leads) {
    const at = startTs - lead * 60 * 1000;
    if (at <= Date.now() + 1000) continue; // too late to be useful
    const entry = {
      key: `${groupId}:pre:${lead}`,
      id: groupId,
      guildId: interaction.guildId,
      type,
      title,
      channelId: config.channelId,
      roleId,
      startTs,
      at,
      kind: 'pre',
      leadMinutes: lead,
      messageId: announcement.id,
    };
    pending.push(entry);
    scheduled.push(entry);
  }

  // Only clan wars get the "live" ping. Raids, rogue wars and convoys are
  // announced once and then left alone.
  if (type === 'war') {
    const liveEntry = {
      key: `${groupId}:live`,
      id: groupId,
      guildId: interaction.guildId,
      type,
      title,
      channelId: config.channelId,
      roleId,
      startTs,
      at: startTs,
      kind: 'live',
      leadMinutes: 0,
      messageId: announcement.id,
    };
    pending.push(liveEntry);
    scheduled.push(liveEntry);
  }

  savePending(pending);
  for (const entry of scheduled) schedulePing(interaction.client, entry);

  const lines = [`Posted in <#${config.channelId}>.`];
  if (type === 'war') {
    const leadText = scheduled
      .filter((entry) => entry.kind === 'pre')
      .map((entry) => `${entry.leadMinutes} min`)
      .join(', ');
    lines.push(
      leadText
        ? `Also pinging at ${leadText} before the start, and once when it goes live.`
        : 'It starts too soon for extra pings, so this is the only one.',
    );
  } else if (scheduled.some((entry) => entry.kind === 'pre')) {
    const lead = scheduled.find((entry) => entry.kind === 'pre').leadMinutes;
    lines.push(`It will be pinged once more ${lead} minutes before the start.`);
  } else {
    lines.push('One ping sent — nothing else is scheduled for it.');
  }
  if (scheduled.length) {
    lines.push(`ID \`${groupId}\` — use \`/calloff id:${groupId}\` to cancel the scheduled pings.`);
  }

  return interaction.editReply(lines.join('\n'));
}

async function handleCalloff(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const config = loadConfig(interaction.guildId);
  if (config && !mayAnnounce(interaction.member, config)) {
    return interaction.editReply('Only admins and the announcer role can cancel alerts.');
  }

  const requested = interaction.options.getString('id');
  const mine = loadPending().filter((entry) => entry.guildId === interaction.guildId);

  if (!requested) {
    if (!mine.length) return interaction.editReply('Nothing is scheduled right now.');
    const groups = new Map();
    for (const entry of mine) {
      if (!groups.has(entry.id)) groups.set(entry.id, entry);
    }
    const lines = [...groups.values()].map(
      (entry) => `\`${entry.id}\` — ${entry.title} (starts <t:${Math.floor(entry.startTs / 1000)}:R>)`,
    );
    return interaction.editReply(
      `Scheduled pings:\n${lines.join('\n')}\n\nUse \`/calloff id:\` to cancel one.`,
    );
  }

  const id = requested.trim().toUpperCase();
  const targets = mine.filter((entry) => entry.id === id);
  if (!targets.length) return interaction.editReply(`Nothing scheduled with the ID \`${id}\`.`);

  for (const entry of targets) {
    const timer = timers.get(entry.key);
    if (timer) clearTimeout(timer);
    timers.delete(entry.key);
  }
  savePending(loadPending().filter((entry) => !(entry.guildId === interaction.guildId && entry.id === id)));

  return interaction.editReply(`Cancelled the scheduled pings for **${targets[0].title}**.`);
}

/* ------------------------------------------------------------------ */
/* Client                                                              */
/* ------------------------------------------------------------------ */

const token = (process.env.DISCORD_TOKEN || '').trim();
if (!token) {
  console.error('Missing DISCORD_TOKEN. Add it in your host\'s variables (or a local .env file).');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (!interaction.guildId) {
    return interaction
      .reply({ content: 'Use these commands inside your server.', flags: MessageFlags.Ephemeral })
      .catch(() => {});
  }

  try {
    switch (interaction.commandName) {
      case 'setup':
        return await handleSetup(interaction);
      case 'war':
      case 'raid':
      case 'roguewar':
      case 'convoy':
        return await handleAlert(interaction, interaction.commandName);
      case 'calloff':
        return await handleCalloff(interaction);
      default:
        return undefined;
    }
  } catch (err) {
    console.error(`Command /${interaction.commandName} failed:`, err);
    const payload = {
      content: 'Something went wrong on my end. Try again in a moment.',
      flags: MessageFlags.Ephemeral,
    };
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply(payload);
    } catch {
      /* the interaction is already gone */
    }
    return undefined;
  }
});

let started = false;

async function onReady() {
  if (started) return;
  started = true;

  const guildId = (process.env.GUILD_ID || '').trim() || null;
  try {
    await registerCommands(client, guildId);
  } catch (err) {
    console.error('Could not register slash commands:', err);
  }

  const now = Date.now();
  const pending = loadPending().filter((entry) => entry.at > now);
  savePending(pending);
  for (const entry of pending) schedulePing(client, entry);
  if (pending.length) console.log(`Restored ${pending.length} scheduled ping(s).`);

  console.log(`Logged in as ${client.user.tag}.`);
}

client.once('clientReady', onReady);
client.once('ready', onReady);
client.on('error', (err) => console.error('Client error:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

client.login(token).catch((err) => {
  console.error('Could not log in. Is the token correct?', err.message);
  process.exit(1);
});