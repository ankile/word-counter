declare module "wink-lemmatizer" {
  interface WinkLemmatizer {
    verb(word: string): string;
    noun(word: string): string;
    adjective(word: string): string;
  }
  const winkLemmatizer: WinkLemmatizer;
  export default winkLemmatizer;
}
