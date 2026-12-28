// Keeps credentials out of the index. A match drops the whole file. This lowers the risk
// of storing a secret; it cannot guarantee that every secret is detected.

const BLOCKED_NAMES = [
  /^\.env/, /\.env$/, /^env(\.[\w-]+)*\.local$/,
  /\.(pem|key|p12|pfx|jks|keystore|ppk)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /^\.(npmrc|pypirc|netrc|pgpass|git-credentials|htpasswd)$/,
  /^_netrc$/,
  /^credentials(\.(json|ya?ml|toml|ini|xml|txt))?$/,
  /^secrets?(\.[\w-]+)*\.(json|ya?ml|toml|ini|txt)$/,
  /^(client_secret|service[-_]?account)[\w.-]*\.json$/,
  /\.tf(state|vars)(\.backup)?$/, /\.tfvars\.json$/,
  /^kubeconfig$/,
];

export function secretNameReason(relativePath: string): string | null {
  const folders = relativePath.toLowerCase().split('/');
  const name = folders.pop() ?? '';
  const blocked = folders.some((folder) => folder.startsWith('.env'))
    || BLOCKED_NAMES.some((pattern) => pattern.test(name));
  return blocked ? 'secret file name' : null;
}

// Filler that documentation and templates put where a key goes.
const FILLER = /x{8}|\*{4}|\.\.\.|EXAMPLE|[Cc]hange[-_]?me|[Pp]laceholder|[Rr]eplace[-_]?me|your[-_]/;

// Every scan must stay linear on a 1 MB minified line: all quantifiers are bounded, and a
// match cannot start in the middle of a token. An escape inside a string ("\n") or URL
// encoding ("%3D") also ends the token before it.
const START = String.raw`(?:(?<![\w-])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))`;
const key = (source: string) => new RegExp(`${START}(?:${source})`, 'g');

const KEY_PATTERNS: [string, RegExp][] = [
  ['an AWS access key', key(String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])`)],
  ['a GitHub token', key(String.raw`gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255}`)],
  ['a GitLab token', key(String.raw`glpat-[A-Za-z0-9_-]{20,128}`)],
  ['an Anthropic API key', key(String.raw`sk-ant-[A-Za-z0-9_-]{20,200}`)],
  ['an OpenRouter API key', key(String.raw`sk-or-v1-[A-Za-z0-9]{32,128}`)],
  // Unprefixed keys allow no hyphen, so that long kebab-case names do not match.
  ['an OpenAI-style API key', key(String.raw`sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,200}|[A-Za-z0-9]{32,200})`)],
  ['a Google API key', key(String.raw`AIza[0-9A-Za-z_-]{35}`)],
  ['a Google OAuth secret', key(String.raw`GOCSPX-[A-Za-z0-9_-]{20,64}`)],
  ['a Google access token', key(String.raw`ya29\.[A-Za-z0-9_-]{30,2048}`)],
  ['a Slack token', key(String.raw`xox[abceoprs]-[0-9A-Za-z-]{10,200}`)],
  ['a Slack app token', key(String.raw`xapp-[0-9A-Za-z-]{20,200}`)],
  ['a Slack webhook', /hooks\.slack\.com\/services\/T\w{1,32}\/B\w{1,32}\/\w{16,64}/g],
  ['a Stripe key', key(String.raw`(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,200}|whsec_[0-9A-Za-z]{24,200}`)],
  ['a Voyage API key', key(String.raw`pa-(?=[A-Za-z0-9_-]{0,100}[A-Z])(?=[A-Za-z0-9_-]{0,100}[0-9])[A-Za-z0-9_-]{40,200}`)],
  ['an npm token', key(String.raw`npm_[A-Za-z0-9]{36,64}`)],
  ['a Hugging Face token', key(String.raw`hf_[A-Za-z0-9]{30,100}`)],
  ['a Groq API key', key(String.raw`gsk_[A-Za-z0-9]{40,100}`)],
  ['an xAI API key', key(String.raw`xai-[A-Za-z0-9]{40,128}`)],
  ['a Perplexity API key', key(String.raw`pplx-[A-Za-z0-9]{32,100}`)],
  ['a Replicate token', key(String.raw`r8_[A-Za-z0-9]{30,64}`)],
  ['a Tavily API key', key(String.raw`tvly-(?:dev-)?[A-Za-z0-9]{24,64}`)],
  ['a LangSmith API key', key(String.raw`lsv2_(?:pt|sk)_[A-Za-z0-9_]{24,80}`)],
  ['a Supabase token', key(String.raw`sbp_[A-Za-z0-9]{32,64}|sb_secret_[A-Za-z0-9_-]{20,100}`)],
  ['a SendGrid API key', key(String.raw`SG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{32,64}`)],
  ['a DigitalOcean token', key(String.raw`dop_v1_[A-Za-z0-9]{40,100}`)],
  ['a Databricks token', key(String.raw`dapi[0-9a-f]{32}(?![0-9A-Za-z])`)],
  // The header must be followed by key material: code that only names the header stays.
  ['a private key', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn]|["'+,]){0,100}(?:[A-Za-z0-9+/]{16}|Proc-Type:|Version:|Comment:)/g],
  ['a JWT', key(String.raw`eyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{10,1024}`)],
];

// user:password@host
const CONNECTION = /:\/\/[^\s:/@'"`]{0,256}:([^\s/'"`@]{1,512})@(\[[^\]\s]{0,64}\]|[^\s:/'"`?#,)]{1,255})/g;
// Hosts that only exist on the developer's machine or in documentation.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|([\w-]+\.)*example(\.(com|org|net))?)$/i;
const DUMMY_PASSWORD = /^(\$.*|<.*>|\{.*\}|%.*|password|pass|pwd|secret|token)$/i;

// Bounded, or a long run of the keywords themselves would take quadratic time.
const SECRET_NAME = String.raw`(?<![\w-])[\w-]{0,60}(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]{0,60}`;
// The value is the second group of each.
const VALUE = String.raw`(["'\x60])([^"'\x60\s]{16,4096})\1`;
const assignment = (before: string) => new RegExp(before + VALUE, 'gi');
const QUOTED_ASSIGNMENTS = [
  // name = "…", "name": "…", and with a type in between: name: str = "…"
  assignment(String.raw`${SECRET_NAME}["']?[ \t]{0,20}(?::[ \t]{0,20}[A-Za-z_][\w.\[\]<>| ]{0,60}=|:|=>?)[ \t]{0,20}`),
  // A literal fallback: process.env.NAME || "…"
  assignment(String.raw`${SECRET_NAME}["']?[\])]?[ \t]{0,20}(?:\|\||\?\?)[ \t\r\n]{0,40}`),
  assignment(String.raw`(?:getenv|environ\.get)\([ \t]{0,20}["']${SECRET_NAME}["'][ \t]{0,20},[ \t\r\n]{0,40}`),
];
// Without quotes a value in source code is an expression, so this only reads config and prose.
const BARE_ASSIGNMENT = new RegExp(String.raw`^[ \t-]{0,80}(?:export[ \t]{1,20})?${SECRET_NAME}[ \t]{0,20}[:=][ \t]{0,20}([^\s"'#]{16,4096})[ \t]{0,20}(?:#.{0,500})?\r?$`, 'gim');
const BARE_EXTENSIONS = new Set(['.yaml', '.yml', '.toml', '.md', '.mdx', '.txt']);

// Generic names catch much that is not secret: require a mix of letters and digits, and
// reject URLs, paths, dependency references, interpolations and expressions.
const NOT_RANDOM = /^([a-z][a-z0-9+.-]*:\/\/|(file|link|workspace|npm|catalog|portal):|\.{0,2}\/|\$|<)|\$\{|\{\{|\(|process\.env|dummy|example/i;
// Short lowercase words joined by - or _, each with a small number at most: a test fixture.
const WORDS = /^(?:[a-z]{1,12}\d{0,4}|\d{1,4})(?:[-_](?:[a-z]{1,12}\d{0,4}|\d{1,4}))+$/;

// The name of an environment variable, as in c.env.API_KEY_V2: it says where a key is read.
const ENV_NAME = /^(?:[A-Za-z_$][\w$]{0,60}\.){0,4}env\.[A-Z][A-Z0-9]{0,40}(?:_[A-Z0-9]{1,40}){1,10}[,;]?$/;

// A value that is a regular expression, as in TOKEN_STRINGS = '[A-Za-z0-9._~+/-]+=*'. Strict, so
// that a secret with brackets in it does not pass: every letter and digit has to belong to a range,
// an escape or a repeat count, and there has to be a character class.
const CLASS = String.raw`\[\^?(?:a-z|A-Z|0-9|a-f|A-F|\\{1,2}[wsdWSD]|\\{1,2}[^A-Za-z0-9\\]|[^A-Za-z0-9\\\]])+\]`;
const SYNTAX = String.raw`\{\d{1,4}(?:,\d{0,4})?\}|\\{1,2}[wsdbWSDB]|\\{1,2}[^A-Za-z0-9\\]|[^A-Za-z0-9\\\[\]{]|\{(?!\d)`;
const REGEX_VALUE = new RegExp(`^(?:${SYNTAX})*${CLASS}(?:${CLASS}|${SYNTAX})*$`);

function looksRandom(value: string): boolean {
  return /[A-Za-z]/.test(value) && /[0-9]/.test(value)
    && !NOT_RANDOM.test(value)
    && !WORDS.test(value)
    && !ENV_NAME.test(value)
    && !REGEX_VALUE.test(value)
    && !FILLER.test(value);
}

// SQL sets passwords without = or ":", often short ones: the statement around the literal is what
// tells. The literal is '…', ''…'' (inside another string) or $tag$…$tag$.
const LITERAL = String.raw`(?:[Ee]?''(?=[^'\s,;)])([^']{1,1024})''|[Ee]?'((?:[^']|''){0,1024})'|\$([A-Za-z_]\w{0,60})?\$([\s\S]{0,1024}?)\$\3\$)`;
const sql = (before: string) => new RegExp(before + LITERAL, 'gi');
// A keyword before a literal. The literal is only looked at, so that a string which ends in the
// word cannot swallow the statement behind it.
const keyword = (before: string) => new RegExp(`${before}(?=${LITERAL})`, 'gi');
// What has to stand before the keyword, in the same statement: looked for backwards from it, which
// costs far less than trying every ROLE or USER of a file.
const ACCOUNT = String.raw`\b(?:CREATE|ALTER)\s{1,40}(?:ROLE|USER|GROUP)\b`;
const LOOK_BACK = 700;
const SQL_PASSWORDS: [RegExp, RegExp][] = [
  // Accounts, and the options of user mappings, servers and subscriptions.
  [keyword(String.raw`\bPASSWORD\s{1,40}`), new RegExp(String.raw`${ACCOUNT}|\bOPTIONS\s{0,40}\(`, 'i')],
  // MySQL.
  [
    keyword(String.raw`\bIDENTIFIED\s{1,40}(?:WITH\s{1,40}["'\x60]?\w{1,64}["'\x60]?\s{1,40})?(?:BY|AS)\s{1,40}(?:PASSWORD\s{1,40})?`),
    new RegExp(String.raw`${ACCOUNT}|\bGRANT\b`, 'i'),
  ],
];
// password=… in the connection string of a subscription or of dblink. The value is group 1 or 2.
const SQL_CONNINFO = /\b(?:CONNECTION|dblink(?:_connect(?:_u)?|_exec|_open|_send_query)?)\s{0,40}(?:\(\s{0,40})?(?:'[^'=]{0,100}'\s{0,40},\s{0,40})?(?:'|\$\w{0,60}\$)[^'$]{0,500}?\bpassword\s{0,10}=\s{0,10}(?:''([^']{1,512})''|([^\s'"$]{1,512}))/gi;
// Secret stores and custom settings, where only a random-looking value tells a secret apart.
const SQL_STORES = [
  sql(String.raw`\bcreate_secret\s{0,40}\(\s{0,40}`),
  sql(String.raw`\bupdate_secret\s{0,40}\([^;,]{0,100},\s{0,40}`),
];
// The setting's name is group 1, the value one of 2, 3 or 5.
const SQL_SETTINGS = [
  /\bSET\s{1,40}(?:(?:LOCAL|SESSION)\s{1,40})?((?:"?\w{1,60}"?\.){1,4}"?\w{1,60}"?)\s{1,40}TO\s{1,40}/,
  /\bset_config\s{0,40}\(\s{0,40}'([\w.]{1,200})'\s{0,40},\s{0,40}/,
].map(({ source }) => new RegExp(source + LITERAL.replace('\\3', '\\4'), 'gi'));
const SECRET_SETTING = /secret|token|passw|pwd|key/i;
// What is left of an expression that builds a statement, as in ''' || pw || '''.
const CONCATENATION = /^['\s]{0,8}\|\|/;

// Each comment becomes a space. One pass, whatever is left open: once no */ is left, none is
// looked for again.
function withoutComments(content: string): string {
  const opener = /\/\*|--/g;
  const kept: string[] = [];
  let from = 0;
  let closable = true;
  for (let match = opener.exec(content); match; match = opener.exec(content)) {
    let end: number;
    if (match[0] === '--') {
      end = content.indexOf('\n', match.index);
      if (end === -1) end = content.length;
    } else {
      if (!closable) continue;
      end = content.indexOf('*/', match.index + 2);
      closable = end !== -1;
      if (!closable) continue;
      end += 2;
    }
    kept.push(content.slice(from, match.index), ' ');
    from = opener.lastIndex = end;
  }
  kept.push(content.slice(from));
  return kept.join('');
}

function sqlReason(content: string): string | null {
  // As written, which also finds commented-out statements, and with comments out of the way.
  const bare = withoutComments(content).replace(/\s+/g, ' ');
  for (const text of [content, bare]) {
    const isPassword = (value = '') => value.trim() !== ''
      && !DUMMY_PASSWORD.test(value) && !FILLER.test(value) && !CONCATENATION.test(value);
    for (const [pattern, context] of SQL_PASSWORDS) {
      for (const match of text.matchAll(pattern)) {
        if (!isPassword(match[1] ?? match[2] ?? match[4])) continue;
        const before = text.slice(Math.max(0, match.index - LOOK_BACK), match.index);
        if (context.test(before.slice(before.lastIndexOf(';') + 1))) return 'contains a password set in SQL';
      }
    }
    for (const match of text.matchAll(SQL_CONNINFO)) {
      if (isPassword(match[1] ?? match[2])) return 'contains a password set in SQL';
    }
    for (const pattern of SQL_STORES) {
      for (const match of text.matchAll(pattern)) {
        if (looksRandom(match[1] ?? match[2] ?? match[4] ?? '')) return 'contains a value assigned to a secret name';
      }
    }
    for (const pattern of SQL_SETTINGS) {
      for (const match of text.matchAll(pattern)) {
        if (SECRET_SETTING.test(match[1]) && looksRandom(match[2] ?? match[3] ?? match[5] ?? '')) {
          return 'contains a value assigned to a secret name';
        }
      }
    }
  }
  return null;
}

export function secretContentReason(content: string, extension: string): string | null {
  for (const [label, pattern] of KEY_PATTERNS) {
    for (const [match] of content.matchAll(pattern)) {
      if (!FILLER.test(match)) return `contains ${label}`;
    }
  }
  for (const [, password, host] of content.matchAll(CONNECTION)) {
    if (!LOCAL_HOST.test(host) && !DUMMY_PASSWORD.test(password) && !FILLER.test(password)) {
      return 'contains a connection string with a password';
    }
  }
  for (const pattern of QUOTED_ASSIGNMENTS) {
    for (const match of content.matchAll(pattern)) {
      if (looksRandom(match[2])) return 'contains a value assigned to a secret name';
    }
  }
  if (BARE_EXTENSIONS.has(extension)) {
    for (const match of content.matchAll(BARE_ASSIGNMENT)) {
      if (looksRandom(match[1])) return 'contains a value assigned to a secret name';
    }
  }
  return extension === '.sql' ? sqlReason(content) : null;
}
