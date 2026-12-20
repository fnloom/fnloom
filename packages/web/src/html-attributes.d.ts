/**
 * HTML attributes the web app's templates use that Vue's element types don't list: `webkitdirectory` (a file input
 * that picks a folder; every current browser has it). Vue Language Tools 4 checks a native element's attributes.
 */
export {};

declare module 'vue' {
  interface InputHTMLAttributes {
    webkitdirectory?: boolean | 'true' | 'false';
  }
}
