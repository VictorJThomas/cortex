import test from 'node:test';
import assert from 'node:assert/strict';
import { secretContentReason, secretNameReason } from './secrets';

// Every key-shaped value is assembled at run time, so none is committed.
const mixed = (length: number) => 'aB3d'.repeat(length).slice(0, length);

test('finds keys, private keys, tokens and inline passwords', () => {
  const cases: [string, string][] = [
    ['AWS', `id = ${'AK' + 'IA'}${'Q7XW2MNP4RTS9ZBC'}`],
    ['GitHub', `${'gh' + 'p_'}${mixed(36)}`],
    ['GitHub', `${'github' + '_pat_'}${mixed(60)}`],
    ['Anthropic', `${'sk-' + 'ant-'}api03-${mixed(40)}`],
    ['OpenAI', `${'sk-' + 'proj-'}${mixed(48)}`],
    ['Google', `${'AI' + 'za'}${mixed(35)}`],
    ['Slack', `${'xo' + 'xb-'}1234567890-${mixed(16)}`],
    ['Stripe', `${'sk' + '_live_'}${mixed(24)}`],
    ['Voyage', `${'pa' + '-'}${mixed(43)}`],
    ['private key', `${'-----BEGIN ' + 'RSA PRIVATE KEY-----'}\n${mixed(64)}\n`],
    ['private key', `"key": "${'-----BEGIN ' + 'PRIVATE KEY-----'}\\n${mixed(64)}"`],
    ['JWT', ['eyJ' + mixed(12), 'eyJ' + mixed(20), mixed(30)].join('.')],
    ['password', `postgres://admin:${mixed(14)}@db.prod.internal:5432/app`],
    ['assigned', `const client_secret = '${mixed(32)}';`],
    ['assigned', `{ "apiKey": "${mixed(24)}" }`],
    ['assigned', `DB_PASSWORD: ${mixed(20)}`],
  ];
  for (const [label, text] of cases) {
    const reason = secretContentReason(`before\n${text}\nafter\n`, '.yaml');
    assert.ok(reason, `${label}: not found`);
    assert.ok(reason.includes(label), `${label}: got ${reason}`);
    assert.ok(!reason.includes(text), 'the reason never holds the match');
  }
});

test('leaves placeholders and local development credentials alone', () => {
  const clean = [
    'DATABASE_URL=postgresql://cortex:cortex_dev@localhost:5433/cortex',
    "'postgres://cortex:cortex_test@127.0.0.1:5434/cortex_test'",
    "githubUrl.replace('https://', `https://x-access-token:${accessToken}@`)",
    'postgresql://cortex:...@db.example.com/cortex',
    'postgres://user:password@host.example.com/db',
    'postgres://user:<password>@db.internal/app',
    'AUTH_SECRET=  # generate with: openssl rand -base64 32',
    "const AUTH_SECRET = 'test';",
    'ANTHROPIC_API_KEY=your-anthropic-api-key-here-123',
    `api_key: "${'sk-' + 'ant-'}xxxxxxxxxxxxxxxxxxxxxxxx"`,
    `${'AK' + 'IA'}IOSFODNN7EXAMPLE`,
    'const apiKey = process.env.ANTHROPIC_API_KEY;',
    'password: z.string().min(8).max(128),',
    "tokenUrl: 'https://github.com/login/oauth/access_token2'",
    "const tokenKind = 'refresh_token_expired_error';",
    'verificationTokensTable: verificationTokens,',
    'sk-circle-fade-dot-with-a-very-long-css-class-name',
    "if (key.startsWith('-----BEGIN PRIVATE KEY-----')) {}",
  ];
  for (const line of clean) assert.equal(secretContentReason(line, '.yaml'), null, line);
});

test('finds keys of other providers without a secret-like name on the line', () => {
  const hex = (length: number) => 'a1b2'.repeat(length).slice(0, length);
  const keys = [
    `${'np' + 'm_'}${mixed(36)}`,
    `${'h' + 'f_'}${mixed(34)}`,
    `${'gl' + 'pat-'}${mixed(20)}`,
    `${'sk-' + 'or-v1-'}${hex(64)}`,
    `${'gs' + 'k_'}${mixed(52)}`,
    `${'xa' + 'i-'}${mixed(80)}`,
    `${'pp' + 'lx-'}${mixed(48)}`,
    `${'r' + '8_'}${mixed(37)}`,
    `${'tv' + 'ly-'}${mixed(32)}`,
    `${'tv' + 'ly-dev-'}${mixed(32)}`,
    `${'ls' + 'v2_pt_'}${hex(32)}_${hex(10)}`,
    `${'sb' + 'p_'}${hex(40)}`,
    `${'sb_' + 'secret_'}${mixed(31)}`,
    `${'S' + 'G.'}${mixed(22)}.${mixed(43)}`,
    `${'GOC' + 'SPX-'}${mixed(28)}`,
    `${'ya' + '29.'}${mixed(80)}`,
    `${'dop' + '_v1_'}${hex(64)}`,
    `${'da' + 'pi'}${hex(32)}`,
    `${'xo' + 'xc-'}1234567890-1234567890-${hex(32)}`,
  ];
  for (const key of keys) {
    const reason = secretContentReason(`value: (${key})\n`, '.ts');
    assert.ok(reason, `not found: ${key.slice(0, 8)}`);
    assert.ok(!reason.includes(key));
  }
  const words = ['npm_config_registry_url_for_scoped_packages', 'hf_hub_download(repo_id)', 'xai-explanations-overview',
    'dapiClient', 'SG.Elements.render()', 'r8_optimization_flags', 'glpat-short'];
  for (const line of words) assert.equal(secretContentReason(line, '.ts'), null, line);
});

test('finds a key after an escape or URL encoding', () => {
  const key = `${'gh' + 'p_'}${mixed(36)}`;
  for (const before of ['\\n', '\\r', '\\t', '%3D', '%3d']) {
    assert.ok(secretContentReason(`"a${before}${key}"`, '.json'), before);
  }
});

test('finds typed assignments and fallback literals', () => {
  const value = mixed(32);
  const lines = [
    `const API_KEY: string = '${value}';`,
    `api_key: str = "${value}"`,
    `password: Optional[str] = "${value}"`,
    `const token: string | undefined = "${value}";`,
    `const t = process.env.TOKEN || "${value}";`,
    `const t = process.env.TOKEN ?? '${value}';`,
    `const t = process.env['API_KEY'] ||\n  "${value}";`,
    `t = os.getenv("TOKEN", "${value}")`,
    `t = os.environ.get('CLIENT_SECRET', '${value}')`,
  ];
  for (const line of lines) assert.ok(secretContentReason(line, '.ts'), line);
});

test('leaves dependency references and word-only fixtures alone', () => {
  const lines = [
    '"@scope/tokens": "file:../design/tokens-v2",',
    '"@scope/tokens": "link:../design/tokens-v2",',
    '"@scope/tokens": "workspace:^1.2.3-beta.10",',
    '"@scope/tokens": "npm:@other/tokens@1.2.3",',
    '"@scope/tokens": "catalog:design-system-v2",',
    "const token = 'session-token-for-user-1';",
    "const secret = 'test_secret_value_v2';",
  ];
  for (const line of lines) assert.equal(secretContentReason(line, '.json'), null, line);
  // Provider patterns do not get that allowance.
  assert.ok(secretContentReason(`const token = '${'gl' + 'pat-'}only-short-lowercase-words';`, '.ts'));
});

test('a 1 MB line of near-matches is scanned in linear time', () => {
  const units = [
    'a', 'A', '-', ' ', 'token', 'secret_', 'password="', 'api_key=', 'pa-', 'sk-', 'sk-ant-', 'gh' + 'p_',
    'xox' + 'b-', 'AI' + 'za', 'eyJ', 'eyJ-', 'eyJaaaaaaaa.', '://', '://a:', '://a:b', '.example',
    'hooks.slack.com/services/T', '-----BEGIN ', 'PRIVATE KEY', '-----BEGIN PRIVATE KEY----- ',
    'var a=b.token,c="d";',
    'np' + 'm_', 'h' + 'f_', 'gl' + 'pat-', 'sk-or-v1-', 'gs' + 'k_', 'xai-', 'pplx-', 'r8_', 'tvly-', 'lsv2_pt_',
    'sbp_', 'sb_secret_', 'SG.', 'SG.aaaaaaaaaaaaaaaaaaaaaa.', 'GOCSPX-', 'ya29.', 'dop_v1_', 'dapi', 'xoxc-',
    '\\neyJ', '\\n' + 'pa-', '%3DeyJ', '%3Dpa-', '\\n', '%3D',
    'token: ', 'token: str ', 'token || ', 'token ?? "', 'getenv("token", ', "token']",
    'const t = "a-a-a-a-a-a-a-a-',
    'token="[a-z0-9]', 'token="[a-z]+', 'token="^\\\\w{1,2}',
  ];
  // A long value that nearly passes as words only.
  units.push(`token="${'ab-'.repeat(1300)}!1"\n`);
  // Long values that nearly pass as regular expressions.
  units.push(`token="${'[a-z0-9]{2}+'.repeat(300)}a1"\n`, `token="[${'a-z0-9.'.repeat(500)}a1"\n`);
  for (const unit of units) {
    const line = unit.repeat(Math.ceil((1024 * 1024) / unit.length)).slice(0, 1024 * 1024);
    const started = Date.now();
    secretContentReason(line, '.yaml');
    const took = Date.now() - started;
    // Generous for a loaded machine; quadratic backtracking takes minutes here.
    assert.ok(took < 5000, `${JSON.stringify(unit)} took ${took} ms`);
  }
});

test('blocks secret file names', () => {
  for (const name of ['.env', 'a/.env.example', 'prod.env', 'x.pem', 'id_rsa', '.npmrc',
    'credentials.json', 'secrets.yaml', 'main.tfstate', '.aws/credentials', 'secrets.prod.json',
    'secrets.staging.local.yaml', 'prod.tfvars.json', 'env.local', '.env.d/db.sh', 'a/.envs/prod/values.yaml']) {
    assert.equal(secretNameReason(name), 'secret file name', name);
  }
  for (const name of ['env.ts', 'secrets.ts', 'secrets.test.ts', 'credentials.ts', 'id_rsa.pub', 'keys.md', 'env/local.md', 'environment.md']) {
    assert.equal(secretNameReason(name), null, name);
  }
});

test('the name of an environment variable is not a key', () => {
  for (const line of ['apiKey: c.env.API_KEY_V2', 'token: env.AUTH_TOKEN_2024,', 'const apiKey = import.meta.env.API_KEY_V2;']) {
    assert.equal(secretContentReason(line, '.md'), null, line);
  }
  // Only an upper-case name after `env`: a value written the same way is still refused.
  for (const line of [`password: env.${mixed(24)}`, `apiKey: c.env.${mixed(24)}`]) {
    assert.ok(secretContentReason(line, '.md'), line);
  }
});

test('a regular expression or character class assigned to a secret name is not a secret', () => {
  for (const line of [
    "const TOKEN_STRINGS = '[A-Za-z0-9._~+/-]+=*';",
    "const tokenPattern = '^[A-Za-z0-9_-]{20,128}$';",
    'const SECRET_REGEX = "^(?:[a-f0-9]{32}|[A-Z0-9]{40})$";',
    'const PASSWORD_RULE = "^[\\\\w!@#$%-]{8,4096}$";',
  ]) {
    assert.equal(secretContentReason(line, '.ts'), null, line);
  }
  assert.equal(secretContentReason('token_pattern: "[A-Za-z0-9+/]{32,}={0,2}"\n', '.yaml'), null);
});

test('a value with brackets in it is still a secret', () => {
  const value = mixed(12);
  for (const secret of [
    `${value}[${value}]${value}`,
    `[${value}]${value}`,
    `[${mixed(24)}]`,
    `${value}[A-Za-z0-9]+`,
    `[A-Za-z0-9]+${value}`,
    `[A-Za-z0-9${value}]+`,
    `^[a-z]{4}-${value}$`,
  ]) {
    assert.ok(secretContentReason(`const token = '${secret}';`, '.ts'), secret);
    assert.ok(secretContentReason(`token: ${secret}\n`, '.yaml'), secret);
  }
});

const PASSWORD_REASON = 'contains a password set in SQL';
const VALUE_REASON = 'contains a value assigned to a secret name';

test('finds a literal password that SQL sets without = or :', () => {
  // Short and without digits, as real passwords often are.
  const pw = 'hun' + 'ter';
  for (const sql of [
    `CREATE ROLE app WITH LOGIN PASSWORD '${pw}';`,
    `alter user app password '${pw}';`,
    `ALTER ROLE "app" ENCRYPTED PASSWORD E'${pw}\\'x';`,
    `CREATE USER app\n  LOGIN -- the app; only\n  /* rotated; 'yearly' */\n  CONNECTION LIMIT 5\n  PASSWORD\n  -- value\n  '${pw}';`,
    `CREATE GROUP g PASSWORD $$${pw}$$;`,
    `ALTER ROLE app PASSWORD $pw$${pw}$pw$;`,
    `-- ALTER ROLE app PASSWORD '${pw}';`,
    `DO $$ BEGIN CREATE ROLE app LOGIN PASSWORD '${pw}'; END $$;`,
    `EXECUTE 'ALTER ROLE app PASSWORD ''${pw}''';`,
    `CREATE USER 'app'@'%' IDENTIFIED BY '${pw}';`,
    `ALTER USER app IDENTIFIED WITH mysql_native_password BY '${pw}';`,
    `create user app identified with 'caching_sha2_password' by '${pw}';`,
    `GRANT ALL ON db.* TO app IDENTIFIED BY '${pw}';`,
    `CREATE USER MAPPING FOR app SERVER s OPTIONS (user 'a', password '${pw}');`,
    `ALTER SERVER s OPTIONS (SET password '${pw}');`,
    `CREATE SUBSCRIPTION s CONNECTION 'host=db.internal user=r password=${pw}' PUBLICATION p;`,
    `SELECT dblink_connect('c', 'host=db dbname=x password=${pw}');`,
    `SELECT * FROM dblink('password=''${pw}'' host=db', 'select 1') AS t(a int);`,
    // A comment of any length between the keyword and the value.
    `ALTER ROLE app PASSWORD /* ${'long '.repeat(200)}*/ '${pw}';`,
    // A string ending in the word must not swallow the statement behind it.
    `ALTER USER app SET a TO 'password '; ALTER USER app PASSWORD '${pw}';`,
  ]) {
    assert.equal(secretContentReason(sql, '.sql'), PASSWORD_REASON, sql);
    assert.equal(secretContentReason(sql.replace(/\n/g, '\r\n'), '.sql'), PASSWORD_REASON, sql);
  }
  // Only SQL files are read this way.
  assert.equal(secretContentReason(`ALTER USER app PASSWORD '${pw}';`, '.ts'), null);
});

test('leaves SQL that only names a password, or holds a placeholder, alone', () => {
  for (const sql of [
    'ALTER ROLE app PASSWORD NULL;',
    "ALTER ROLE app PASSWORD '';",
    "ALTER ROLE app PASSWORD '<password>';",
    "ALTER ROLE app PASSWORD '${DB_PASSWORD}';",
    "ALTER ROLE app PASSWORD :'app_password';",
    "ALTER ROLE app PASSWORD 'changeme';",
    "ALTER ROLE app PASSWORD 'password';",
    "EXECUTE format('ALTER ROLE app PASSWORD %L', pw);",
    "EXECUTE format('ALTER ROLE app PASSWORD ''%s''', pw);",
    "EXECUTE 'ALTER ROLE app PASSWORD ' || quote_literal(pw) || ' VALID UNTIL ''infinity''';",
    "EXECUTE 'ALTER ROLE app PASSWORD ''' || pw || '''';",
    'CREATE USER app IDENTIFIED BY RANDOM PASSWORD;',
    "CREATE TABLE users (\n  password text NOT NULL DEFAULT 'x',\n  password_hash text\n);",
    "COMMENT ON COLUMN users.password IS 'bcrypt';",
    "-- The password 'column' is hashed.",
    "CREATE POLICY p ON users USING (method = 'password' AND role = 'member');",
    "INSERT INTO help (title, body) VALUES ('Reset your password ', 'Click here');",
    "ALTER USER app SET search_path TO 'public'; INSERT INTO t VALUES ('password ', 'b');",
    "CREATE SUBSCRIPTION s CONNECTION 'host=db user=r password=<password>' PUBLICATION p;",
    "CREATE SUBSCRIPTION s CONNECTION 'host=db user=r' PUBLICATION p;",
    "CREATE FOREIGN TABLE f (password text) SERVER s OPTIONS (table_name 'users');",
  ]) {
    assert.equal(secretContentReason(sql, '.sql'), null, sql);
  }
});

test('finds a random literal put into a SQL secret store or setting', () => {
  const value = mixed(24);
  for (const sql of [
    `SELECT vault.create_secret('${value}');`,
    `select vault.create_secret(\n  '${value}', 'name');`,
    `SELECT vault.update_secret('9f0c', '${value}');`,
    `ALTER DATABASE postgres SET "app.jwt_secret" TO '${value}';`,
    `ALTER ROLE app SET app.settings.service_key TO '${value}';`,
    `SELECT set_config('app.api_key', '${value}', false);`,
  ]) {
    assert.equal(secretContentReason(sql, '.sql'), VALUE_REASON, sql);
  }
  for (const sql of [
    "ALTER DATABASE postgres SET \"app.jwt_secret\" TO 'from-the-environment';",
    `ALTER DATABASE postgres SET "app.release" TO '${value}';`,
    "SELECT set_config('app.current_user_id', '42', true);",
    "SELECT set_config('app.api_key', current_setting('x'), false);",
    "SELECT vault.create_secret(new_secret, 'name');",
    "SET statement_timeout TO '5s';",
  ]) {
    assert.equal(secretContentReason(sql, '.sql'), null, sql);
  }
});

test('scanning a SQL file of near-matches takes time in proportion to its size', () => {
  const units = [
    "'", "''", '$$', '$a', '/*', '/* ', '*/', '--', '-- ', ' ', '\n', ';',
    'alter role ', "alter role password '", "password '", "create user a identified by '", 'identified with x ',
    'options (', "options (password '", 'connection ', "connection 'password=", "dblink('", 'password=',
    'create_secret(', "update_secret('", 'set ', 'set a.key to ', 'set_config(', "set_config('a.key', ",
    "alter role /* a */ -- b\n ", "alter user a password $$",
  ];
  units.push(`alter role a password '${"''".repeat(600)}`, `create user a identified by ''${'a'.repeat(1100)}`);
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const time = (text: string) => {
    const started = performance.now();
    secretContentReason(text, '.sql');
    return performance.now() - started;
  };
  // Growth, not a time limit: a busy computer slows both sizes alike. Four times the text takes
  // about 4 times as long when linear and 16 times when quadratic.
  for (const unit of units) {
    const small = fill(unit, 256 * 1024);
    const large = fill(unit, 1024 * 1024);
    let best = [Infinity, Infinity];
    // Up to 5 runs of each, taking turns, so that one stall does not decide.
    let grows = true;
    for (let run = 0; run < 5 && grows; run++) {
      best = [Math.min(best[0], time(small)), Math.min(best[1], time(large))];
      // Below 20 ms the clock and the garbage collector decide more than the scan.
      grows = best[1] >= 10 * Math.max(best[0], 20);
    }
    assert.ok(!grows, `${JSON.stringify(unit.slice(0, 60))} took ${best[0]} ms, then ${best[1]} ms for 4 times the text`);
  }
});
