/**
 * Decks: Markdown slides (the dialect is in parse.ts), changed by slide id, checked (with how full each slide is),
 * and made into PDF and PNG slides (Typst), an editable PowerPoint file (pptxgenjs), one HTML file and Markdown.
 */
export {
  COLUMN_LAYOUTS, DECK_FONTS, DECK_LAYOUTS, DECK_SCALES, DECK_SIZES, DECK_THEMES, LOGO_CORNERS, SLIDE_ID, deckOutline, deckText, normalizeDeck, parseDeck, splitDeck,
  type DeckFront, type DeckLayout, type DeckSize, type DeckTheme, type Directive, type ParsedDeck, type Slide,
} from './parse.ts';
export {
  insertSlide, moveSlide, readSlide, removeSlide, replaceSlide, setDeckBrand, setDeckStyle, setSlideNotes, slideText, type DeckBrand, type DeckEdit, type DeckStyle, type SlideParts,
} from './ops.ts';
export { checkDeck, SLIDE_WORDS } from './check.ts';
export { makeDeckFile, type DeckCharts, type DeckFormat } from './make.ts';
export { SLIDE_SIZES, lookOf, measureDeck } from './typst.ts';
export { slideDesign, type SlideDesign, type Segment } from './design.ts';
