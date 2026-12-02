// Text module imports (wrangler "Text" rule): *.html resolves to its content string.
declare module "*.html" {
  const content: string;
  export default content;
}
