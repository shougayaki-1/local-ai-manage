import { createElement } from 'react';
import { MaterialSymbol } from './components/MaterialSymbol.tsx';
import { createTheme } from '@mui/material/styles';
import { jaJP } from '@mui/material/locale';

function SelectChevron({ className }: { className?: string }) {
  return createElement('span', { className, 'aria-hidden': true },
    createElement(MaterialSymbol, { name: 'arrow_drop_down', size: 24 }));
}

export interface M3ColorRoles {
  primaryContainer: string;
  onPrimaryContainer: string;
  secondaryContainer: string;
  onSecondaryContainer: string;
  tertiary: string;
  onTertiary: string;
  tertiaryContainer: string;
  onTertiaryContainer: string;
  surface: string;
  surfaceDim: string;
  surfaceBright: string;
  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;
  onSurface: string;
  onSurfaceVariant: string;
  outline: string;
  outlineVariant: string;
  successContainer: string;
  onSuccessContainer: string;
  warningContainer: string;
  onWarningContainer: string;
  errorContainer: string;
  onErrorContainer: string;
  infoContainer: string;
  onInfoContainer: string;
}

export interface M3ShapeScale {
  extraSmall: number;
  small: number;
  medium: number;
  large: number;
  extraLarge: number;
  full: number;
}

export const M3_SHAPE: M3ShapeScale = {
  extraSmall: 6,
  small: 10,
  medium: 14,
  large: 20,
  extraLarge: 28,
  full: 9999,
};

declare module '@mui/material/styles' {
  interface CssThemeVariables {
    enabled: true;
  }
  interface Palette {
    m3: M3ColorRoles;
  }
  interface PaletteOptions {
    m3?: M3ColorRoles;
  }
  interface Theme {
    m3Shape: M3ShapeScale;
  }
  interface ThemeOptions {
    m3Shape?: M3ShapeScale;
  }
}

export const APP_FONT_FAMILY = [
  '"Google Sans Flex Variable"',
  '"Noto Sans JP Variable"',
  '"Hiragino Sans"',
  '"Hiragino Kaku Gothic ProN"',
  'system-ui',
  '-apple-system',
  'sans-serif',
].join(',');

export const MONOSPACE_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

export const LIGHT_M3_TOKENS: M3ColorRoles = {
  primaryContainer: '#D3E3FD',
  onPrimaryContainer: '#041E49',
  secondaryContainer: '#D7E3F8',
  onSecondaryContainer: '#0F1D32',
  tertiary: '#00639B',
  onTertiary: '#FFFFFF',
  tertiaryContainer: '#CEE5FF',
  onTertiaryContainer: '#001D33',
  surface: '#F8FAFD',
  surfaceDim: '#D8DFE9',
  surfaceBright: '#FFFFFF',
  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#F0F4FA',
  surfaceContainer: '#E9EFF8',
  surfaceContainerHigh: '#E1E8F3',
  surfaceContainerHighest: '#D8E2F0',
  onSurface: '#1A1C1E',
  onSurfaceVariant: '#43474E',
  outline: '#74777F',
  outlineVariant: '#D3DBE5',
  successContainer: '#CEEAD6',
  onSuccessContainer: '#072711',
  warningContainer: '#FFE0B2',
  onWarningContainer: '#3B1800',
  errorContainer: '#F9DEDC',
  onErrorContainer: '#410E0B',
  infoContainer: '#D3E3FD',
  onInfoContainer: '#041E49',
};

export const DARK_M3_TOKENS: M3ColorRoles = {
  primaryContainer: '#0842A0',
  onPrimaryContainer: '#D3E3FD',
  secondaryContainer: '#33445C',
  onSecondaryContainer: '#D8E4FA',
  tertiary: '#7FCFFF',
  onTertiary: '#003355',
  tertiaryContainer: '#004A77',
  onTertiaryContainer: '#C2E7FF',
  surface: '#101318',
  surfaceDim: '#0B0E12',
  surfaceBright: '#2E3542',
  surfaceContainerLowest: '#0B0E12',
  surfaceContainerLow: '#161A21',
  surfaceContainer: '#1B2028',
  surfaceContainerHigh: '#242A34',
  surfaceContainerHighest: '#2E3542',
  onSurface: '#E3E6EC',
  onSurfaceVariant: '#BFC6D2',
  outline: '#8C93A0',
  outlineVariant: '#353C47',
  successContainer: '#0F3D22',
  onSuccessContainer: '#C4EED0',
  warningContainer: '#552B00',
  onWarningContainer: '#FFE0B2',
  errorContainer: '#601410',
  onErrorContainer: '#F9DEDC',
  infoContainer: '#004A77',
  onInfoContainer: '#CEE5FF',
};

export function createAppTheme(density: 'compact' | 'standard' = 'compact') {
  const dense = density === 'compact';

  return createTheme(
    {
      cssVariables: {
        colorSchemeSelector: 'data',
      },
      m3Shape: M3_SHAPE,
      colorSchemes: {
        light: {
          palette: {
            primary: {
              main: '#0B57D0',
              dark: '#0842A0',
              light: '#4C8DF6',
              contrastText: '#FFFFFF',
            },
            secondary: {
              main: '#4E5E7A',
              dark: '#35445E',
              light: '#7484A0',
              contrastText: '#FFFFFF',
            },
            success: {
              main: '#137333',
              contrastText: '#FFFFFF',
            },
            warning: {
              main: '#9A4600',
              contrastText: '#FFFFFF',
            },
            error: {
              main: '#B3261E',
              contrastText: '#FFFFFF',
            },
            info: {
              main: '#00639B',
              contrastText: '#FFFFFF',
            },
            background: {
              default: LIGHT_M3_TOKENS.surface,
              paper: LIGHT_M3_TOKENS.surfaceContainerLowest,
            },
            text: {
              primary: LIGHT_M3_TOKENS.onSurface,
              secondary: LIGHT_M3_TOKENS.onSurfaceVariant,
            },
            divider: LIGHT_M3_TOKENS.outlineVariant,
            m3: LIGHT_M3_TOKENS,
          },
        },
        dark: {
          palette: {
            primary: {
              main: '#A8C7FA',
              dark: '#7CACF8',
              light: '#D3E3FD',
              contrastText: '#062E6F',
            },
            secondary: {
              main: '#BDC7DC',
              dark: '#8E99AF',
              light: '#DCE4F5',
              contrastText: '#273141',
            },
            success: {
              main: '#81C995',
              contrastText: '#072711',
            },
            warning: {
              main: '#FFB74D',
              contrastText: '#3B1800',
            },
            error: {
              main: '#F2B8B5',
              contrastText: '#601410',
            },
            info: {
              main: '#7FCFFF',
              contrastText: '#003355',
            },
            background: {
              default: DARK_M3_TOKENS.surface,
              paper: DARK_M3_TOKENS.surfaceContainer,
            },
            text: {
              primary: DARK_M3_TOKENS.onSurface,
              secondary: DARK_M3_TOKENS.onSurfaceVariant,
            },
            divider: DARK_M3_TOKENS.outlineVariant,
            m3: DARK_M3_TOKENS,
          },
        },
      },
      spacing: 8,
      shape: {
        borderRadius: M3_SHAPE.medium,
      },
      typography: {
        fontFamily: APP_FONT_FAMILY,
        fontSize: 13.5,
        h4: {
          fontSize: '1.625rem',
          fontWeight: 700,
          lineHeight: 1.25,
          letterSpacing: '-0.02em',
        },
        h5: {
          fontSize: '1.375rem',
          fontWeight: 700,
          lineHeight: 1.3,
          letterSpacing: '-0.015em',
        },
        h6: {
          fontSize: '1rem',
          fontWeight: 600,
          lineHeight: 1.4,
          letterSpacing: '-0.005em',
        },
        subtitle1: {
          fontSize: '0.9375rem',
          fontWeight: 600,
          lineHeight: 1.4,
        },
        subtitle2: {
          fontSize: '0.8125rem',
          fontWeight: 600,
          lineHeight: 1.4,
        },
        body1: {
          fontSize: '0.875rem',
          lineHeight: 1.55,
        },
        body2: {
          fontSize: '0.8125rem',
          lineHeight: 1.55,
        },
        caption: {
          fontSize: '0.75rem',
          lineHeight: 1.45,
        },
      },
      components: {
        MuiAppBar: {
          defaultProps: {
            elevation: 0,
            color: 'transparent',
          },
          styleOverrides: {
            root: ({ theme }) => ({
              backgroundColor: theme.vars.palette.m3.surface,
              color: theme.vars.palette.m3.onSurface,
              borderBottom: `1px solid ${theme.vars.palette.m3.outlineVariant}`,
              backgroundImage: 'none',
            }),
          },
        },
        MuiDrawer: {
          styleOverrides: {
            paper: ({ theme }) => ({
              backgroundColor: theme.vars.palette.m3.surfaceContainerLow,
              color: theme.vars.palette.m3.onSurface,
              backgroundImage: 'none',
            }),
          },
        },
        MuiPaper: {
          defaultProps: {
            elevation: 0,
          },
          styleOverrides: {
            root: {
              backgroundImage: 'none',
            },
            outlined: ({ theme }) => ({
              backgroundColor: theme.vars.palette.m3.surfaceContainerLowest,
              borderColor: theme.vars.palette.m3.outlineVariant,
              borderRadius: M3_SHAPE.large,
            }),
          },
        },
        MuiTableHead: {
          styleOverrides: {
            root: ({ theme }) => ({
              backgroundColor: theme.vars.palette.m3.surfaceContainerLow,
            }),
          },
        },
        MuiTableCell: {
          styleOverrides: {
            root: ({ theme }) => ({
              padding: dense ? '8px 12px' : '12px 16px',
              fontSize: '0.8125rem',
              verticalAlign: 'middle',
              borderColor: theme.vars.palette.m3.outlineVariant,
            }),
            head: ({ theme }) => ({
              fontWeight: 600,
              fontSize: '0.75rem',
              letterSpacing: '0.02em',
              color: theme.vars.palette.m3.onSurfaceVariant,
              whiteSpace: 'nowrap',
            }),
          },
        },
        MuiTableRow: {
          styleOverrides: {
            root: ({ theme }) => ({
              '&.MuiTableRow-hover:hover': {
                backgroundColor: theme.vars.palette.m3.surfaceContainerLow,
              },
              '&:last-child td': {
                borderBottom: 0,
              },
            }),
          },
        },
        MuiButton: {
          defaultProps: {
            size: dense ? 'small' : 'medium',
            disableElevation: true,
          },
          styleOverrides: {
            root: {
              borderRadius: M3_SHAPE.full,
              textTransform: 'none',
              fontWeight: 600,
              letterSpacing: '0.01em',
            },
            outlined: ({ theme }) => ({
              borderColor: theme.vars.palette.m3.outlineVariant,
            }),
          },
        },
        MuiIconButton: {
          styleOverrides: {
            root: {
              borderRadius: M3_SHAPE.full,
            },
          },
        },
        MuiChip: {
          defaultProps: {
            size: 'small',
          },
          styleOverrides: {
            root: {
              borderRadius: 8,
              fontWeight: 600,
              fontSize: '0.75rem',
            },
            filled: ({ theme }) => ({
              '&.MuiChip-colorPrimary': {
                backgroundColor: theme.vars.palette.m3.primaryContainer,
                color: theme.vars.palette.m3.onPrimaryContainer,
              },
              '&.MuiChip-colorSecondary': {
                backgroundColor: theme.vars.palette.m3.secondaryContainer,
                color: theme.vars.palette.m3.onSecondaryContainer,
              },
              '&.MuiChip-colorSuccess': {
                backgroundColor: theme.vars.palette.m3.successContainer,
                color: theme.vars.palette.m3.onSuccessContainer,
              },
              '&.MuiChip-colorWarning': {
                backgroundColor: theme.vars.palette.m3.warningContainer,
                color: theme.vars.palette.m3.onWarningContainer,
              },
              '&.MuiChip-colorError': {
                backgroundColor: theme.vars.palette.m3.errorContainer,
                color: theme.vars.palette.m3.onErrorContainer,
              },
              '&.MuiChip-colorInfo': {
                backgroundColor: theme.vars.palette.m3.infoContainer,
                color: theme.vars.palette.m3.onInfoContainer,
              },
              '&.MuiChip-colorDefault': {
                backgroundColor: theme.vars.palette.m3.surfaceContainerHigh,
                color: theme.vars.palette.m3.onSurfaceVariant,
              },
            }),
          },
        },
        MuiSelect: {
          defaultProps: { IconComponent: SelectChevron },
        },
        MuiCheckbox: {
          defaultProps: {
            icon: createElement(MaterialSymbol, { name: 'check_box_outline_blank' }),
            checkedIcon: createElement(MaterialSymbol, { name: 'check_box', filled: true }),
            indeterminateIcon: createElement(MaterialSymbol, { name: 'indeterminate_check_box' }),
          },
        },
        MuiAlert: {
          defaultProps: {
            iconMapping: {
              success: createElement(MaterialSymbol, { name: 'check_circle' }),
              info: createElement(MaterialSymbol, { name: 'info' }),
              warning: createElement(MaterialSymbol, { name: 'warning' }),
              error: createElement(MaterialSymbol, { name: 'error' }),
            },
          },
          styleOverrides: {
            root: {
              borderRadius: M3_SHAPE.medium,
            },
          },
        },
        MuiDialog: {
          styleOverrides: {
            paper: ({ theme, ownerState }) => ({
              borderRadius: ownerState.fullScreen ? 0 : M3_SHAPE.extraLarge,
              backgroundColor: theme.vars.palette.m3.surfaceContainerLowest,
              border: `1px solid ${theme.vars.palette.m3.outlineVariant}`,
            }),
          },
        },
        MuiMenu: {
          styleOverrides: {
            paper: ({ theme }) => ({
              borderRadius: M3_SHAPE.medium,
              backgroundColor: theme.vars.palette.m3.surfaceContainerLowest,
              border: `1px solid ${theme.vars.palette.m3.outlineVariant}`,
              boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
            }),
          },
        },
        MuiLinearProgress: {
          styleOverrides: {
            root: ({ theme }) => ({
              borderRadius: M3_SHAPE.full,
              height: 6,
              backgroundColor: theme.vars.palette.m3.surfaceContainerHighest,
            }),
            bar: {
              borderRadius: M3_SHAPE.full,
            },
          },
        },
        MuiTab: {
          styleOverrides: {
            root: {
              textTransform: 'none',
              minHeight: 40,
              fontWeight: 600,
            },
          },
        },
      },
    },
    jaJP,
  );
}
