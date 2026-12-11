import { createTheme } from '@mui/material/styles';
import { jaJP } from '@mui/material/locale';

declare module '@mui/material/styles' {
  interface CssThemeVariables {
    enabled: true;
  }
}

export const MONOSPACE_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

export function createAppTheme(density: 'compact' | 'standard' = 'compact') {
  const dense = density === 'compact';

  return createTheme(
    {
      cssVariables: {
        colorSchemeSelector: 'data',
      },
      colorSchemes: {
        light: {
          palette: {
            primary: {
              main: '#1976D2',
              dark: '#1565C0',
              light: '#42A5F5',
            },
            background: {
              default: '#F5F5F5',
              paper: '#FFFFFF',
            },
            divider: '#E0E3E7',
            warning: { main: '#A34A00', contrastText: '#FFFFFF' },
            info: { main: '#006D9F', contrastText: '#FFFFFF' },
          },
        },
        dark: {
          palette: {
            primary: {
              main: '#64B5F6',
              dark: '#1565C0',
              light: '#90CAF9',
              contrastText: '#0A1929',
            },
            background: {
              default: '#121417',
              paper: '#1B1F24',
            },
            divider: '#2C323B',
          },
        },
      },
      spacing: 8,
      shape: {
        borderRadius: 6,
      },
      typography: {
        fontFamily: [
          'Roboto',
          '"Hiragino Sans"',
          '"Hiragino Kaku Gothic ProN"',
          '"Noto Sans JP"',
          'system-ui',
          '-apple-system',
          'sans-serif',
        ].join(','),
        fontSize: 13,
        h5: {
          fontSize: '1.15rem',
          fontWeight: 600,
          lineHeight: 1.35,
        },
        h6: {
          fontSize: '0.975rem',
          fontWeight: 600,
          lineHeight: 1.4,
        },
        subtitle1: {
          fontSize: '0.9rem',
          fontWeight: 600,
        },
        subtitle2: {
          fontSize: '0.8125rem',
          fontWeight: 600,
        },
        body2: {
          fontSize: '0.8125rem',
          lineHeight: 1.5,
        },
      },
      components: {
        MuiAppBar: {
          defaultProps: {
            elevation: 0,
          },
          styleOverrides: {
            root: ({ theme }) => ({
              backgroundColor: '#1976D2',
              color: '#FFFFFF',
              borderBottom: '1px solid rgba(255, 255, 255, 0.12)',
              ...theme.applyStyles('dark', {
                backgroundColor: '#1565C0',
              }),
            }),
          },
        },
        MuiPaper: {
          defaultProps: {
            elevation: 0,
          },
          styleOverrides: {
            outlined: {
              backgroundImage: 'none',
            },
          },
        },
        MuiTableCell: {
          styleOverrides: {
            root: {
              padding: dense ? '6px 10px' : '10px 14px',
              fontSize: '0.8125rem',
              verticalAlign: 'middle',
            },
            head: {
              fontWeight: 600,
              whiteSpace: 'nowrap',
            },
          },
        },
        MuiButton: {
          defaultProps: {
            size: dense ? 'small' : 'medium',
          },
          styleOverrides: {
            root: {
              textTransform: 'none',
              fontWeight: 500,
            },
          },
        },
        MuiChip: {
          defaultProps: {
            size: 'small',
          },
          styleOverrides: {
            root: {
              borderRadius: 4,
              fontWeight: 500,
            },
          },
        },
        MuiTab: {
          styleOverrides: {
            root: {
              textTransform: 'none',
              minHeight: 40,
              fontWeight: 500,
            },
          },
        },
      },
    },
    jaJP,
  );
}
