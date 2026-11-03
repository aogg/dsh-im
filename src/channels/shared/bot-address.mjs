/**
 * Plain-text copies of the bot's own name in front of the message body.
 *
 * Clients usually turn an "@bot" selection into the platform's mention
 * placeholder, which each channel already strips. A reader who types or pastes
 * the bot's display name instead leaves that name in the body as ordinary text
 * (`@ AI 助手，杂项  /new 标题`), and every anchored command parser then sees a
 * prompt instead of a command.
 *
 * This helper removes exactly that prefix — one address, only at the very
 * start, only for the names the channel resolved for *this bot* — so `/new`,
 * `/help` and every other command recognize the same text they would receive
 * without it. An address to another member, or an "@" anywhere after the start
 * of the text, is never touched.
 */

/** Separators an address may be followed by, and which a prefix may absorb. */
const ADDRESS_SEPARATORS = /[\s\u3000,，、:：;；·。.！!？?~～]/u;

/** A command may follow its address with no separator at all: "@bot/new". */
const COMMAND_START = /[/／]/u;

/** Another address may follow directly; the next layer strips it. */
const ADDRESS_START = /[@＠]/u;

/** Bound on repeated "@bot @bot" copies; clients never insert more than a couple. */
const MAX_ADDRESS_LAYERS = 3;

function normalizedNames(names) {
  const list = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name === 'string' && name.trim()) list.push(name.trim());
  }
  // Longest first: a bot named "AI 助手 2" must not be half-matched by "AI 助手".
  return list.sort((left, right) => right.length - left.length);
}

/**
 * Match `name` at `cursor`, tolerating the whitespace a client may insert (or
 * drop) between characters: "@ AI 助手，杂项" still names "AI 助手，杂项".
 * Returns the end offset of the matched name, or -1.
 */
function matchNameAt(text, cursor, name) {
  const pattern = name
    .split('')
    .map((character) => (ADDRESS_SEPARATORS.test(character) && character.trim() === ''
      ? '\\s*'
      : `${character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*`))
    .join('');
  const match = new RegExp(`^${pattern}`, 'u').exec(text.slice(cursor));
  return match ? cursor + match[0].length : -1;
}

function stripOneAddress(text, names) {
  const address = /^[\s\u3000]*[@＠][\s\u3000]*/u.exec(text);
  if (!address) return text;
  const cursor = address[0].length;
  for (const name of names) {
    const end = matchNameAt(text, cursor, name);
    if (end < 0) continue;
    const rest = text.slice(end);
    // The name must be the whole address: text directly glued to it means the
    // mention was only a prefix of a longer word, and stripping would mangle
    // the reader's own words. A command may follow directly ("@bot/new").
    if (rest && !ADDRESS_SEPARATORS.test(rest[0]) && !COMMAND_START.test(rest[0])
      && !ADDRESS_START.test(rest[0])) return text;
    const body = rest.replace(new RegExp(`^${ADDRESS_SEPARATORS.source}*`, 'u'), '');
    return body;
  }
  return text;
}

/**
 * Remove a leading plain-text address naming this bot.
 *
 * `names` are the bot's own display names for the current message (a channel
 * resolves them from the platform, e.g. from the mention entry that identifies
 * the bot). Anything else is left untouched: without a name there is nothing to
 * identify, and the helper never guesses.
 */
export function stripBotAddressPrefix(text, names) {
  if (typeof text !== 'string' || !text) return text;
  const candidates = normalizedNames(names);
  if (candidates.length === 0) return text;
  let result = text;
  for (let layer = 0; layer < MAX_ADDRESS_LAYERS; layer += 1) {
    const stripped = stripOneAddress(result, candidates);
    if (stripped === result) break;
    result = stripped;
  }
  return result;
}
