/** A value as one word of a POSIX shell command, whatever it holds. */
export const shQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Puts each ${name} of values into a shell command, quoted for where it stands: bare, inside
 * "…" or inside '…'. So "${remotePath}" in a config keeps working, and a file name holding
 * a space, a ";" or "$(…)" stays one word instead of becoming part of the command.
 */
export function substitute(command: string, values: Map<string, string>): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const name = /^\$\{(\w+)\}/.exec(command.slice(i));
    const value = name ? values.get(name[1]) : undefined;
    if (name && value !== undefined) {
      out +=
        quote === "'"
          ? value.replace(/'/g, `'\\''`)
          : quote === '"'
            ? value.replace(/[\\"$`]/g, '\\$&')
            : shQuote(value);
      i += name[0].length - 1;
      continue;
    }
    const c = command[i];
    out += c;
    if (c === '\\' && quote !== "'") {
      out += command[++i] ?? '';
    } else if (!quote && (c === '"' || c === "'")) {
      quote = c;
    } else if (c === quote) {
      quote = '';
    }
  }
  return out;
}
