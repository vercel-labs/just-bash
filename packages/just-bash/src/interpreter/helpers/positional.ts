const isPositionalKey = (key: string): boolean => /^[1-9]\d*$/.test(key);

export function clearPositionalParams(env: Map<string, string>): void {
  for (const key of env.keys()) if (isPositionalKey(key)) env.delete(key);
}

export function replacePositionalParams(
  env: Map<string, string>,
  args: string[],
): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of env)
    if (isPositionalKey(key)) saved.set(key, value);
  clearPositionalParams(env);
  for (const [i, arg] of args.entries()) env.set(String(i + 1), arg);
  return saved;
}

export function restorePositionalParams(
  env: Map<string, string>,
  saved: Map<string, string | undefined>,
): void {
  clearPositionalParams(env);
  for (const [key, value] of saved) {
    if (value === undefined) env.delete(key);
    else env.set(key, value);
  }
}
