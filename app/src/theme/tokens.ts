import { Platform, StyleSheet } from 'react-native';
import {
  darkPalette,
  floatShadow,
  layout,
  lightPalette,
  radius,
  size,
  space,
  weight,
  z,
  type ColorPalette,
  type ShadowToken,
} from '@baton/tokens';

/**
 * Shared design tokens sourced from `@baton/tokens` (§11.1 SSOT).
 * React Native platform-specific typography and hairline width remain defined here.
 */
export type Palette = ColorPalette;
export type Shadow = ShadowToken;

export const light: Palette = lightPalette;
export const dark: Palette = darkPalette;

export const fonts = Platform.select({
  web: {
    serif: 'Georgia, "Iowan Old Style", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", serif',
    sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif',
    mono: '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  },
  default: {
    serif: 'Georgia',
    sans: 'System',
    mono: 'Menlo',
  },
})!;

export const hairline = StyleSheet.hairlineWidth;

export { layout, size, weight, radius, space, z, floatShadow };
