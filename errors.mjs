export class CliError extends Error {
  constructor(code, message, exitCode, details) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) this.details = details;
  }
}

export function usage(message) {
  throw new CliError('usage', message, 2);
}

export function clean(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

export function cleanMultiline(value) {
  return String(value ?? '')
    .split('\n')
    .map(line => line.split('\t').map(clean).join('\t'))
    .join('\n');
}
