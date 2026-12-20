/**
 * HTML attributes the artifacts pages' templates use that Vue's element types don't list: an iframe's `csp` (CSP
 * Embedded Enforcement: the policy the framed page must hold to, where the browser has it). Vue Language Tools 4
 * checks a native element's attributes.
 */
export {};

declare module 'vue' {
  interface IframeHTMLAttributes {
    csp?: string;
  }
}
