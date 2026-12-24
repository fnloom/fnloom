/**
 * The picture a template shows before it has one: the artifacts system writes this address where a picture's slot has no
 * sample of its own (`SAMPLE_PICTURE` in its `shared/slots.ts`), and nothing is kept under it, so it is drawn here.
 */
export const SAMPLE_PICTURE = 'hub://resources/sample/picture.png';

/** A grey box with hills and a sun, as the address of a drawing. */
export const SAMPLE_DRAWING = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 320 180"><rect width="320" height="180" fill="#e2e8f0"/><circle cx="232" cy="56" r="18" fill="#cbd5e1"/><path d="M0 180 96 74l58 62 44-40 122 84z" fill="#94a3b8"/></svg>')}`;
