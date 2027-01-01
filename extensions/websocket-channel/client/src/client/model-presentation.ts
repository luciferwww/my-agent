export function composerModelName(providerId: string, model: { readonly modelId: string; readonly displayName?: string }): string {
  const label = model.displayName ?? model.modelId;
  if (providerId !== 'builtin') return label;
  // Built-in sources qualify their catalog labels; selection still uses the full reference.
  const separator = label.indexOf(' / ');
  return separator > 0 ? label.slice(separator + 3) : label;
}
