export interface ColorPalette {
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgGrouped: string;
  bgFrame: string;
  bgSunken: string;
  bgRaised: string;
  bgInverse: string;
  bgHover: string;
  bgPress: string;
  bgInfo: string;
  bgDanger: string;
  bgSuccess: string;
  bgWarning: string;
  txPrimary: string;
  txSecondary: string;
  txTertiary: string;
  txInverse: string;
  txInfo: string;
  txDanger: string;
  txSuccess: string;
  txWarning: string;
  bdPrimary: string;
  bdSecondary: string;
  bdTertiary: string;
  bdHairline: string;
  bdStrong: string;
  ring: string;
  coral: string;
  coralActive: string;
  accentSoft: string;
  sb: string;
  sbHover: string;
}

export interface ShadowToken {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
}

export declare const brand: {
  readonly ink: string;
  readonly accent: string;
  readonly accentDark: string;
  readonly paper: string;
};

export declare const lightPalette: ColorPalette;
export declare const darkPalette: ColorPalette;

export declare const layout: {
  readonly contentMaxW: number;
  readonly sheetMaxW: number;
  readonly convW: number;
  readonly convWWide: number;
};

export declare const size: {
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly xl: number;
};

export declare const weight: {
  readonly normal: '400';
  readonly bold: '600';
};

export declare const radius: {
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly xl: number;
  readonly full: number;
};

export declare const space: {
  readonly pad: number;
  readonly tap: number;
};

export declare const z: {
  readonly content: number;
  readonly dock: number;
  readonly floatBar: number;
  readonly sheet: number;
};

export declare const motion: {
  readonly ease: string;
  readonly pressMs: number;
  readonly hoverMs: number;
  readonly enterMs: number;
  readonly layoutMs: number;
};

export declare const floatShadow: {
  readonly light: ShadowToken;
  readonly dark: ShadowToken;
};

export declare const tokens: {
  readonly brand: typeof brand;
  readonly light: ColorPalette;
  readonly dark: ColorPalette;
  readonly layout: typeof layout;
  readonly size: typeof size;
  readonly weight: typeof weight;
  readonly radius: typeof radius;
  readonly space: typeof space;
  readonly z: typeof z;
  readonly motion: typeof motion;
  readonly floatShadow: typeof floatShadow;
};
