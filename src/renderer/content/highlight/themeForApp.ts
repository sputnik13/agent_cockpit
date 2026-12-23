import type { ThemeRegistration } from 'shiki/core';

/**
 * The one Shiki theme the code views use (docs/design/ui-ux-revamp.md, "Colour schemes", Code): every colour it
 * gives a token is a CSS variable, the scheme's `--syn-*` code colours or an interface text colour, so the diff, raw
 * and folding views follow the scheme in force with no second tokenization, and tokens do not depend on the scheme.
 *
 * The scopes are those of Shiki's Solarized theme, which the views used before, with each Solarized hue replaced by
 * the code role it stands for: green keyword, cyan string, magenta number, base01 comment, blue function (Solarized
 * also draws variables and tags in it), yellow and orange split into type (classes, types) and constant (language
 * constants, characters, regexps and other invalid or embedded marks).
 */
export const SCHEME_SHIKI_THEME_NAME = 'cockpit-scheme';

const v = (name: string): string => `var(${name})`;
const FG = v('--color-fg');
const FG_STRONG = v('--color-fg-strong');
const KEYWORD = v('--syn-keyword');
const STRING = v('--syn-string');
const NUMBER = v('--syn-number');
const COMMENT = v('--syn-comment');
const FUNC = v('--syn-function');
const TYPE = v('--syn-type');
const CONSTANT = v('--syn-constant');

export const SCHEME_SHIKI_THEME: ThemeRegistration = {
  name: SCHEME_SHIKI_THEME_NAME,
  type: 'dark',
  fg: FG,
  bg: v('--color-bg'),
  colors: { 'editor.foreground': FG, 'editor.background': v('--color-bg') },
  tokenColors: [
    { settings: { foreground: FG } },
    {
      scope: ['meta.embedded', 'source.groovy.embedded', 'string meta.image.inline.markdown', 'variable.legacy.builtin.python'],
      settings: { foreground: FG },
    },
    { scope: 'comment', settings: { fontStyle: 'italic', foreground: COMMENT } },
    { scope: 'string', settings: { foreground: STRING } },
    { scope: 'string.regexp', settings: { foreground: CONSTANT } },
    { scope: 'constant.numeric', settings: { foreground: NUMBER } },
    { scope: ['variable.language', 'variable.other'], settings: { foreground: FUNC } },
    { scope: 'keyword', settings: { foreground: KEYWORD } },
    { scope: 'storage', settings: { fontStyle: 'bold', foreground: FG_STRONG } },
    {
      scope: ['entity.name.class', 'entity.name.type', 'entity.name.namespace', 'entity.name.scope-resolution'],
      settings: { foreground: TYPE },
    },
    { scope: 'entity.name.function', settings: { foreground: FUNC } },
    { scope: 'punctuation.definition.variable', settings: { foreground: KEYWORD } },
    { scope: ['punctuation.section.embedded.begin', 'punctuation.section.embedded.end'], settings: { foreground: CONSTANT } },
    { scope: ['constant.language', 'meta.preprocessor'], settings: { foreground: CONSTANT } },
    { scope: ['support.function.construct', 'keyword.other.new'], settings: { foreground: KEYWORD } },
    { scope: ['constant.character', 'constant.other'], settings: { foreground: CONSTANT } },
    { scope: ['entity.other.inherited-class', 'punctuation.separator.namespace.ruby'], settings: { foreground: TYPE } },
    { scope: 'entity.name.tag', settings: { foreground: FUNC } },
    { scope: 'punctuation.definition.tag', settings: { foreground: COMMENT } },
    { scope: 'entity.other.attribute-name', settings: { foreground: FG_STRONG } },
    { scope: 'support.function', settings: { foreground: FUNC } },
    { scope: 'punctuation.separator.continuation', settings: { foreground: CONSTANT } },
    { scope: ['support.type', 'support.class'], settings: { foreground: TYPE } },
    { scope: 'support.type.exception', settings: { foreground: TYPE } },
    { scope: 'invalid', settings: { foreground: CONSTANT } },
    { scope: ['meta.diff', 'meta.diff.header'], settings: { fontStyle: 'italic', foreground: FUNC } },
    { scope: 'markup.deleted', settings: { foreground: CONSTANT } },
    { scope: 'markup.changed', settings: { foreground: TYPE } },
    { scope: 'markup.inserted', settings: { foreground: KEYWORD } },
    { scope: 'markup.quote', settings: { foreground: KEYWORD } },
    { scope: 'markup.list', settings: { foreground: TYPE } },
    { scope: ['markup.bold', 'markup.italic'], settings: { foreground: NUMBER } },
    { scope: 'markup.inline.raw', settings: { foreground: STRING } },
    { scope: 'markup.heading', settings: { fontStyle: 'bold', foreground: FUNC } },
  ],
};
