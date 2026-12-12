// Text in the language in use. The panels hand their helpers api.i18n's t; a
// helper called without one words its text in English, as Safelight shows a key
// no locale file has.

/** api.i18n.t's shape: the English text as the key, `{name}` placeholders filled. */
export type Translate = (key: string, values?: Readonly<Record<string, string | number>>) => string;

/** The English text, its placeholders filled; one with no value stays as written. */
export const english: Translate = (key, values) =>
  key.replace(/\{(\w+)\}/g, (token, name: string) => (values?.[name] === undefined ? token : String(values[name])));
