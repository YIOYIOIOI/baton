/**
 * Shared design tokens SSOT (§11.1, mirrored in tokens.json and tokens.css).
 * Written as plain ESM so Node 24, Vite 8, Expo Metro, and Jest 29 load it identically.
 */
export const brand = Object.freeze({
  ink: '#22211f',
  accent: '#2455ff',
  accentDark: '#5c82ff',
  paper: '#ffffff',
});

export const lightPalette = Object.freeze({
  bgPrimary: '#ffffff',
  bgSecondary: '#f0f0f2',
  bgTertiary: '#ffffff',
  bgGrouped: '#f2f2f7',
  bgFrame: '#edeef1',
  bgSunken: '#f4f4f6',
  bgRaised: '#ffffff',
  bgInverse: '#22211f',
  bgHover: 'rgba(34, 33, 31, 0.055)',
  bgPress: 'rgba(34, 33, 31, 0.1)',
  bgInfo: '#e2e8ff',
  bgDanger: '#fbe9e7',
  bgSuccess: '#e6f0e6',
  bgWarning: '#fbf0dc',
  txPrimary: '#22211f',
  txSecondary: '#4a4843',
  txTertiary: '#6e6b66',
  txInverse: '#f7f7f8',
  txInfo: '#2455ff',
  txDanger: '#b3261e',
  txSuccess: '#1f6b36',
  txWarning: '#855200',
  bdPrimary: 'rgba(34, 33, 31, 0.40)',
  bdSecondary: 'rgba(34, 33, 31, 0.30)',
  bdTertiary: 'rgba(34, 33, 31, 0.15)',
  bdHairline: 'rgba(34, 33, 31, 0.1)',
  bdStrong: 'rgba(34, 33, 31, 0.17)',
  ring: 'rgba(34, 33, 31, 0.70)',
  coral: '#2455ff',
  coralActive: '#1b40c4',
  accentSoft: '#ecf0ff',
  sb: 'rgba(34, 33, 31, 0.17)',
  sbHover: 'rgba(34, 33, 31, 0.34)',
});

export const darkPalette = Object.freeze({
  bgPrimary: '#232327',
  bgSecondary: '#1f1f22',
  bgTertiary: '#17171a',
  bgGrouped: '#0e0e10',
  bgFrame: '#0d0d0f',
  bgSunken: '#1f1f23',
  bgRaised: '#27272c',
  bgInverse: '#f2f0ea',
  bgHover: 'rgba(242, 240, 234, 0.06)',
  bgPress: 'rgba(242, 240, 234, 0.1)',
  bgInfo: '#20294a',
  bgDanger: '#3a201c',
  bgSuccess: '#1b3a24',
  bgWarning: '#332711',
  txPrimary: '#f2f0ea',
  txSecondary: '#c4c1b9',
  txTertiary: '#9a968e',
  txInverse: '#17171a',
  txInfo: '#7d9bff',
  txDanger: '#f2836f',
  txSuccess: '#7cc48f',
  txWarning: '#e0a94a',
  bdPrimary: 'rgba(242, 240, 234, 0.40)',
  bdSecondary: 'rgba(242, 240, 234, 0.30)',
  bdTertiary: 'rgba(242, 240, 234, 0.15)',
  bdHairline: 'rgba(242, 240, 234, 0.09)',
  bdStrong: 'rgba(242, 240, 234, 0.16)',
  ring: 'rgba(242, 240, 234, 0.70)',
  coral: '#5c82ff',
  coralActive: '#7d9bff',
  accentSoft: '#202538',
  sb: 'rgba(242, 240, 234, 0.17)',
  sbHover: 'rgba(242, 240, 234, 0.32)',
});

export const layout = Object.freeze({
  contentMaxW: 680,
  sheetMaxW: 540,
  convW: 780,
  convWWide: 1040,
});

export const size = Object.freeze({ xs: 13, sm: 15, md: 16, lg: 20, xl: 28 });
export const weight = Object.freeze({ normal: '400', bold: '600' });
export const radius = Object.freeze({ xs: 6, sm: 9, md: 8, lg: 12, xl: 18, full: 9999 });
export const space = Object.freeze({ pad: 18, tap: 44 });
export const z = Object.freeze({ content: 0, dock: 10, floatBar: 20, sheet: 30 });
export const motion = Object.freeze({
  ease: 'cubic-bezier(0.2, 0.7, 0.3, 1)',
  pressMs: 90,
  hoverMs: 140,
  enterMs: 190,
  layoutMs: 260,
});

export const floatShadow = Object.freeze({
  light: Object.freeze({
    shadowColor: '#16161c',
    shadowOffset: Object.freeze({ width: 0, height: 6 }),
    shadowOpacity: 0.08,
    shadowRadius: 20,
    elevation: 4,
  }),
  dark: Object.freeze({
    shadowColor: '#000000',
    shadowOffset: Object.freeze({ width: 0, height: 8 }),
    shadowOpacity: 0.42,
    shadowRadius: 22,
    elevation: 4,
  }),
});

export const tokens = Object.freeze({
  brand,
  light: lightPalette,
  dark: darkPalette,
  layout,
  size,
  weight,
  radius,
  space,
  z,
  motion,
  floatShadow,
});
