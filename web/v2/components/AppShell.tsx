import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Toolbar from '@mui/material/Toolbar';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import type { NavSection, ThemeModeSetting } from '../types/v2.ts';
import { NAV_ITEMS, UI_TEXT } from '../i18n/ja.ts';
import { MaterialSymbol } from './MaterialSymbol.tsx';

export const DRAWER_WIDTH = 256;
export const RAIL_WIDTH = 84;

interface ShellLayout {
  activeNav: NavSection;
  onSelectNav: (nav: NavSection) => void;
  globalPaused: boolean;
  daemonConnected: boolean;
  runningCount: number;
  attentionCount: number;
  pendingReviewCount: number;
  themeMode: ThemeModeSetting;
  onChangeThemeMode: (mode: ThemeModeSetting) => void;
  children: ReactNode;
}

type AppShellProps = ShellLayout & (
  | { runtime?: never; onToggleGlobalPause: () => void; globalConcurrency: number }
  | { runtime: { afterMobileNavigation: () => void; action: ReactNode; status: string }; onToggleGlobalPause?: never; globalConcurrency: number | null }
);

const NAV_ICON_NAMES: Record<NavSection, string> = {
  dashboard: 'space_dashboard',
  projects: 'folder',
  issues: 'assignment',
  sessions: 'terminal',
  agents: 'smart_toy',
  reviews: 'rate_review',
  settings: 'settings',
};

function BrandBadge({ size = 32 }: { size?: number }) {
  return (
    <Box
      aria-hidden="true"
      sx={{
        width: size,
        height: size,
        borderRadius: '10px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        bgcolor: 'm3.primaryContainer',
        color: 'm3.onPrimaryContainer',
      }}
    >
      <MaterialSymbol name="hub" filled size={Math.round(size * 0.6)} weight={500} />
    </Box>
  );
}

export function AppShell({
  activeNav,
  onSelectNav,
  globalPaused,
  onToggleGlobalPause,
  runtime,
  daemonConnected,
  globalConcurrency,
  runningCount,
  attentionCount,
  pendingReviewCount,
  themeMode,
  onChangeThemeMode,
  children,
}: AppShellProps) {
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up('md'));
  const [desktopOpen, setDesktopOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobileSelection = useRef(false);
  const [themeAnchor, setThemeAnchor] = useState<HTMLElement | null>(null);

  const handleSelectNav = (id: NavSection) => {
    onSelectNav(id);
    if (!isDesktop) {
      mobileSelection.current = mobileOpen;
      setMobileOpen(false);
    }
  };

  const handleSelectTheme = (next: ThemeModeSetting) => {
    onChangeThemeMode(next);
    setThemeAnchor(null);
  };

  const badgeForNav = (id: NavSection): number => {
    if (id === 'issues') return attentionCount;
    if (id === 'sessions') return runningCount;
    if (id === 'reviews') return pendingReviewCount;
    return 0;
  };

  const themeIconName =
    themeMode === 'dark' ? 'dark_mode' : themeMode === 'light' ? 'light_mode' : 'brightness_auto';

  const currentSidebarWidth = isDesktop ? (desktopOpen ? DRAWER_WIDTH : RAIL_WIDTH) : 0;

  const activeCount = globalConcurrency === null ? runningCount + '件' : runningCount + ' / ' + globalConcurrency + '件';
  const expandedDrawerContent = (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        bgcolor: 'm3.surfaceContainerLow',
      }}
    >
      <Toolbar
        sx={{
          minHeight: '64px !important',
          pl: 2,
          pr: 1.25,
          gap: 1,
          justifyContent: 'space-between',
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }}>
          <BrandBadge size={32} />
          <Box sx={{ minWidth: 0 }}>
            <Typography
              variant="subtitle1"
              noWrap
              sx={{ fontWeight: 700, letterSpacing: '-0.015em', lineHeight: 1.2 }}
            >
              {UI_TEXT.appName}
            </Typography>
            <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block', lineHeight: 1.2 }}>
              {runtime ? 'v2 · 合成環境' : 'v2 Workspace'}
            </Typography>
          </Box>
        </Box>
        {isDesktop && (
          <Tooltip title="ナビゲーションを折りたたむ">
            <IconButton
              size="small"
              aria-label="サイドバーを閉じる"
              onClick={() => setDesktopOpen(false)}
              sx={{ color: 'text.secondary' }}
            >
              <MaterialSymbol name="left_panel_close" size={20} />
            </IconButton>
          </Tooltip>
        )}
      </Toolbar>

      <List
        component="nav"
        aria-label="メインナビゲーション"
        sx={{ px: 1.25, py: 1, flexGrow: 1, display: 'flex', flexDirection: 'column', gap: 0.5 }}
      >
        {NAV_ITEMS.map((item) => {
          const count = badgeForNav(item.id);
          const selected = activeNav === item.id;
          const isRunningBadge = item.id === 'sessions';
          return (
            <ListItemButton
              key={item.id}
              selected={selected}
              aria-current={selected ? 'page' : undefined}
              aria-label={count > 0 ? `${item.label} ${count}` : item.label}
              onClick={() => handleSelectNav(item.id)}
              sx={{
                borderRadius: '9999px',
                minHeight: 44,
                py: 0.75,
                px: 1.75,
                flexGrow: 0,
                color: selected ? 'm3.onSecondaryContainer' : 'm3.onSurfaceVariant',
                bgcolor: selected ? 'm3.secondaryContainer' : 'transparent',
                '&.Mui-selected': {
                  bgcolor: 'm3.secondaryContainer',
                  color: 'm3.onSecondaryContainer',
                  '&:hover': {
                    bgcolor: 'm3.secondaryContainer',
                  },
                },
                '&:hover': {
                  bgcolor: 'm3.surfaceContainerHigh',
                },
              }}
            >
              <ListItemIcon
                sx={{
                  minWidth: 34,
                  color: selected ? 'm3.onSecondaryContainer' : 'm3.onSurfaceVariant',
                }}
              >
                <MaterialSymbol
                  name={NAV_ICON_NAMES[item.id]}
                  filled={selected}
                  weight={selected ? 500 : 400}
                  size={20}
                />
              </ListItemIcon>
              <ListItemText
                primary={item.label}
                slotProps={{
                  primary: {
                    variant: 'body2',
                    sx: {
                      fontWeight: selected ? 700 : 500,
                      color: 'inherit',
                    },
                    noWrap: true,
                  },
                }}
              />
              {count > 0 && (
                <Box
                  component="span"
                  aria-hidden="true"
                  sx={{
                    ml: 1,
                    minWidth: 22,
                    height: 22,
                    px: 0.75,
                    borderRadius: '9999px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    fontVariantNumeric: 'tabular-nums',
                    bgcolor: isRunningBadge ? 'm3.primaryContainer' : 'm3.warningContainer',
                    color: isRunningBadge ? 'm3.onPrimaryContainer' : 'm3.onWarningContainer',
                  }}
                >
                  {count}
                </Box>
              )}
            </ListItemButton>
          );
        })}
      </List>

      <Box sx={{ p: 1.5 }}>
        <Box
          sx={{
            p: 1.5,
            borderRadius: '16px',
            bgcolor: 'm3.surfaceContainerLowest',
            border: 1,
            borderColor: 'm3.outlineVariant',
            display: 'flex',
            flexDirection: 'column',
            gap: 0.75,
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
            <Typography variant="caption" sx={{ fontWeight: 700, color: 'text.primary' }}>
              {runtime ? '合成環境' : 'デモ環境'}
            </Typography>
            <Box
              component="span"
              aria-hidden="true"
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                bgcolor: daemonConnected ? 'success.main' : 'error.main',
              }}
            />
          </Box>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
            <Typography variant="caption" color="text.secondary">
              接続状態
            </Typography>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                color: daemonConnected ? 'success.main' : 'error.main',
              }}
            >
              {daemonConnected ? '接続済み' : '未接続'}
            </Typography>
          </Box>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
            <Typography variant="caption" color="text.secondary">
              同時実行
            </Typography>
            <Typography
              variant="caption"
              sx={{ fontWeight: 600, color: 'text.primary', fontVariantNumeric: 'tabular-nums' }}
            >
              {activeCount}
            </Typography>
          </Box>
        </Box>
      </Box>
    </Box>
  );

  const railContent = (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        height: '100%',
        bgcolor: 'm3.surfaceContainerLow',
        py: 1.25,
      }}
    >
      <Tooltip title="ナビゲーションを開く" placement="right">
        <IconButton
          aria-label="ナビゲーションを開く"
          onClick={() => setDesktopOpen(true)}
          sx={{ mb: 1.5, color: 'text.primary' }}
        >
          <MaterialSymbol name="left_panel_open" size={22} />
        </IconButton>
      </Tooltip>

      <List
        component="nav"
        aria-label="メインナビゲーション"
        sx={{
          width: '100%',
          px: 0.75,
          py: 0.5,
          flexGrow: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 0.75,
        }}
      >
        {NAV_ITEMS.map((item) => {
          const count = badgeForNav(item.id);
          const selected = activeNav === item.id;
          return (
            <ListItemButton
              key={item.id}
              selected={selected}
              aria-current={selected ? 'page' : undefined}
              aria-label={count > 0 ? `${item.label} ${count}` : item.label}
              onClick={() => handleSelectNav(item.id)}
              sx={{
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 0.25,
                width: '100%',
                px: 0.5,
                py: 0.5,
                flexGrow: 0,
                borderRadius: '14px',
                '&.Mui-selected': {
                  bgcolor: 'transparent',
                  '&:hover': { bgcolor: 'transparent' },
                },
                '&:hover .m3-rail-pill': {
                  bgcolor: selected ? 'm3.secondaryContainer' : 'm3.surfaceContainerHigh',
                },
              }}
            >
              <Box
                className="m3-rail-pill"
                sx={{
                  width: 56,
                  height: 32,
                  borderRadius: '9999px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  position: 'relative',
                  bgcolor: selected ? 'm3.secondaryContainer' : 'transparent',
                  color: selected ? 'm3.onSecondaryContainer' : 'm3.onSurfaceVariant',
                  transition: 'background-color 150ms ease',
                }}
              >
                <MaterialSymbol
                  name={NAV_ICON_NAMES[item.id]}
                  filled={selected}
                  weight={selected ? 500 : 400}
                  size={20}
                />
                {count > 0 && (
                  <Box
                    component="span"
                    aria-hidden="true"
                    sx={{
                      position: 'absolute',
                      top: 2,
                      right: 6,
                      minWidth: 16,
                      height: 16,
                      px: 0.4,
                      borderRadius: '9999px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: '0.625rem',
                      fontWeight: 700,
                      bgcolor: item.id === 'sessions' ? 'primary.main' : 'warning.main',
                      color: item.id === 'sessions' ? 'primary.contrastText' : 'warning.contrastText',
                    }}
                  >
                    {count}
                  </Box>
                )}
              </Box>
              <Typography
                variant="caption"
                noWrap
                sx={{
                  fontSize: '0.68rem',
                  fontWeight: selected ? 700 : 500,
                  color: selected ? 'm3.onSurface' : 'm3.onSurfaceVariant',
                  maxWidth: 74,
                  textAlign: 'center',
                }}
              >
                {item.label}
              </Typography>
            </ListItemButton>
          );
        })}
      </List>

      <Divider flexItem sx={{ mx: 1.5, my: 1 }} />
      <Tooltip title={`接続状態: ${daemonConnected ? '接続済み' : '未接続'} / 同時実行 ${activeCount}`} placement="right">
        <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, py: 0.5 }}>
          <Box
            aria-hidden="true"
            sx={{
              width: 10,
              height: 10,
              borderRadius: '50%',
              bgcolor: daemonConnected ? 'success.main' : 'error.main',
            }}
          />
          <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.68rem', fontVariantNumeric: 'tabular-nums' }}>
            {activeCount}
          </Typography>
        </Box>
      </Tooltip>
    </Box>
  );

  const statusChipConfig = !daemonConnected
    ? {
        label: '未接続',
        icon: 'cloud_off',
        bgcolor: 'm3.errorContainer',
        color: 'm3.onErrorContainer',
      }
    : globalPaused
      ? {
          label: UI_TEXT.pausedState,
          icon: 'pause_circle',
          bgcolor: 'm3.warningContainer',
          color: 'm3.onWarningContainer',
        }
      : {
          label: UI_TEXT.activeState,
          icon: 'check_circle',
          bgcolor: 'm3.primaryContainer',
          color: 'm3.onPrimaryContainer',
        };

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default', overflowX: 'clip' }}>
      <AppBar
        position="fixed"
        sx={{
          zIndex: (t) => isDesktop ? t.zIndex.drawer + 1 : t.zIndex.appBar,
          width: { md: `calc(100% - ${currentSidebarWidth}px)` },
          ml: { md: `${currentSidebarWidth}px` },
          transition: 'width 180ms ease, margin-left 180ms ease',
        }}
      >
        <Toolbar sx={{ minHeight: '64px !important', gap: { xs: 0.5, sm: 1.25 }, px: { xs: 1, sm: 2.5 } }}>
          {!isDesktop && (
            <Tooltip title="メニューを開く" disableFocusListener={Boolean(runtime)}>
              <IconButton
                color="inherit"
                size="small"
                aria-label="ナビゲーションを開く"
                onClick={() => setMobileOpen((prev) => !prev)}
              >
                <MaterialSymbol name="menu" size={22} />
              </IconButton>
            </Tooltip>
          )}

          {(!isDesktop || !desktopOpen) && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <Box sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
                <BrandBadge size={28} />
              </Box>
              <Typography
                variant="subtitle1"
                component="div"
                noWrap
                sx={{
                  fontWeight: 700,
                  fontSize: { xs: '0.875rem', sm: '0.9375rem' },
                  minWidth: 0,
                  letterSpacing: '-0.015em',
                }}
              >
                {UI_TEXT.appName}
              </Typography>
            </Box>
          )}

          <Chip
            icon={
              <MaterialSymbol
                name={statusChipConfig.icon}
                filled
                size={16}
                sx={{ color: 'inherit !important', ml: '6px !important' }}
              />
            }
            color={runtime ? (!daemonConnected || globalPaused ? 'warning' : 'primary') : 'default'}
            label={runtime?.status ?? statusChipConfig.label}
            size="small"
            sx={{
              display: { xs: 'none', sm: 'inline-flex' },
              bgcolor: statusChipConfig.bgcolor,
              color: statusChipConfig.color,
              borderRadius: '9999px',
              height: 28,
              px: 0.5,
              fontWeight: 600,
            }}
          />

          <Box sx={{ flexGrow: 1 }} />

          {runtime ? runtime.action : <Tooltip
            title={
              globalPaused
                ? '新規実行を再開します'
                : '新規実行を一時停止します。実行中のセッションは継続します'
            }
          >
            <Button
              variant={globalPaused ? 'contained' : 'outlined'}
              size="small"
              color={globalPaused ? 'primary' : 'inherit'}
              aria-label={globalPaused ? UI_TEXT.globalResume : UI_TEXT.globalPause}
              startIcon={
                <MaterialSymbol
                  name={globalPaused ? 'play_circle' : 'pause_circle'}
                  filled={globalPaused}
                  size={18}
                />
              }
              onClick={onToggleGlobalPause}
              sx={{
                whiteSpace: 'nowrap',
                flexShrink: 0,
                px: { xs: 1.25, sm: 2 },
                py: 0.65,
                ...(!globalPaused && {
                  bgcolor: 'm3.surfaceContainerLow',
                  borderColor: 'm3.outlineVariant',
                  color: 'm3.onSurface',
                  '&:hover': {
                    bgcolor: 'm3.surfaceContainerHigh',
                    borderColor: 'm3.outline',
                  },
                }),
              }}
            >
              <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
                全体を
              </Box>
              {globalPaused ? '再開' : '一時停止'}
            </Button>
          </Tooltip>}

          <Tooltip title="テーマを切り替える">
            <IconButton
              size="small"
              aria-label="テーマを切り替える"
              onClick={(e) => setThemeAnchor(e.currentTarget)}
              sx={{
                p: { xs: 0.75, sm: 1 },
                color: 'm3.onSurfaceVariant',
                bgcolor: 'm3.surfaceContainerLow',
                '&:hover': { bgcolor: 'm3.surfaceContainerHigh' },
              }}
            >
              <MaterialSymbol name={themeIconName} size={20} />
            </IconButton>
          </Tooltip>

          <Tooltip title="設定を開く">
            <IconButton
              size="small"
              aria-label="設定を開く"
              onClick={() => handleSelectNav('settings')}
              sx={{
                p: { xs: 0.75, sm: 1 },
                color: activeNav === 'settings' ? 'm3.onSecondaryContainer' : 'm3.onSurfaceVariant',
                bgcolor:
                  activeNav === 'settings' ? 'm3.secondaryContainer' : 'm3.surfaceContainerLow',
                '&:hover': {
                  bgcolor:
                    activeNav === 'settings' ? 'm3.secondaryContainer' : 'm3.surfaceContainerHigh',
                },
              }}
            >
              <MaterialSymbol name="settings" filled={activeNav === 'settings'} size={20} />
            </IconButton>
          </Tooltip>
        </Toolbar>
      </AppBar>

      <Menu
        anchorEl={themeAnchor}
        open={Boolean(themeAnchor)}
        onClose={() => setThemeAnchor(null)}
      >
        {(
          [
            { value: 'system', label: 'システムに合わせる', icon: 'brightness_auto' },
            { value: 'light', label: 'ライト', icon: 'light_mode' },
            { value: 'dark', label: 'ダーク', icon: 'dark_mode' },
          ] as const
        ).map((option) => (
          <MenuItem
            key={option.value}
            selected={themeMode === option.value}
            onClick={() => handleSelectTheme(option.value)}
            sx={{ gap: 1.25, minWidth: 184, borderRadius: '8px', mx: 0.5 }}
          >
            <MaterialSymbol name={option.icon} size={18} filled={themeMode === option.value} />
            <Box component="span" sx={{ flexGrow: 1 }}>
              {option.label}
            </Box>
            {themeMode === option.value && <MaterialSymbol name="check" size={16} />}
          </MenuItem>
        ))}
      </Menu>

      <Box
        sx={{
          width: { md: currentSidebarWidth },
          flexShrink: { md: 0 },
          transition: 'width 180ms ease',
        }}
      >
        {isDesktop ? (
          <Drawer
            variant="permanent"
            open
            sx={{
              '& .MuiDrawer-paper': {
                width: currentSidebarWidth,
                boxSizing: 'border-box',
                borderRight: 1,
                borderColor: 'm3.outlineVariant',
                overflowX: 'hidden',
                transition: 'width 180ms ease',
              },
            }}
          >
            {desktopOpen ? expandedDrawerContent : railContent}
          </Drawer>
        ) : (
          <Drawer
            variant="temporary"
            open={mobileOpen}
            onClose={() => setMobileOpen(false)}
            ModalProps={{
              keepMounted: true,
              onTransitionExited: () => {
                if (mobileSelection.current) runtime?.afterMobileNavigation();
                mobileSelection.current = false;
              },
            }}
            sx={{
              '& .MuiDrawer-paper': {
                width: 268,
                boxSizing: 'border-box',
                borderTopRightRadius: 24,
                borderBottomRightRadius: 24,
                borderRight: 1,
                borderColor: 'm3.outlineVariant',
              },
            }}
          >
            {expandedDrawerContent}
          </Drawer>
        )}
      </Box>

      <Box
        component="main"
        sx={{
          flexGrow: 1,
          minWidth: 0,
          width: { xs: '100%', md: `calc(100% - ${currentSidebarWidth}px)` },
          pt: '64px',
          display: 'flex',
          flexDirection: 'column',
          transition: 'width 180ms ease',
        }}
      >
        <Box sx={{ px: { xs: 1.5, sm: 2.5, lg: 3.5, xl: 4 }, py: { xs: 1.5, sm: 2.5 }, width: '100%', minWidth: 0 }}>
          {!runtime && <Box
            role="status"
            sx={{
              mb: 2,
              px: 1.75,
              py: 1,
              borderRadius: '14px',
              bgcolor: 'm3.surfaceContainerLow',
              border: 1,
              borderColor: 'm3.outlineVariant',
              display: 'flex',
              alignItems: 'center',
              gap: 1.25,
            }}
          >
            <MaterialSymbol name="info" size={18} sx={{ color: 'primary.main' }} />
            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.8rem', lineHeight: 1.45 }}>
              {UI_TEXT.demoBanner}
            </Typography>
          </Box>}
          {!runtime && !daemonConnected && (
            <Alert
              severity="error"
              variant="filled"
              icon={<MaterialSymbol name="cloud_off" size={20} />}
              sx={{
                mb: 2,
                py: 0.5,
                px: 1.75,
                borderRadius: '14px',
                '& .MuiAlert-message': { py: 0.5, fontSize: '0.8125rem' },
              }}
            >
              デモの接続が切れています。最後に取得した情報を表示しています。
            </Alert>
          )}
          {children}
        </Box>
      </Box>
    </Box>
  );
}
