// backend/evaluation/safety/classifier/cli-args.js
/** Strict flag parsing for the classifier CLIs (both can spend money or change what is served, so a typo must
 *  never be ignored). `spec` maps a flag name (without --) to 'value' or 'boolean'. Returns { help: true } when
 *  --help or -h appears anywhere; otherwise { help: false, values } with the raw string (value flags) or true
 *  (boolean flags) for each flag given. Throws on an unknown flag, a positional argument, a repeated flag, or a
 *  value flag without a value. */
export function parseFlags(argv, spec) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${JSON.stringify(token)} (see --help)`);
    const name = token.slice(2);
    if (!Object.hasOwn(spec, name)) throw new Error(`unknown flag ${token} (see --help)`);
    if (Object.hasOwn(values, name)) throw new Error(`flag ${token} given more than once`);
    if (spec[name] === 'boolean') { values[name] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`flag ${token} requires a value`);
    values[name] = value;
    i++;
  }
  return { help: false, values };
}
