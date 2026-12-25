/** "category.update" → "categoryUpdate": an operation's label is `sync.ops.<this>`. */
export const opKey = (type: string) =>
  type.replace(/\.(\w)/, (_, c: string) => c.toUpperCase());
