import { useState } from 'react';
import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Badge from '@mui/material/Badge';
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
import AssignmentIcon from '@mui/icons-material/Assignment';
import BrightnessAutoIcon from '@mui/icons-material/BrightnessAuto';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import DarkModeIcon from '@mui/icons-material/DarkMode';
import DashboardIcon from '@mui/icons-material/Dashboard';
import FolderIcon from '@mui/icons-material/Folder';
import LightModeIcon from '@mui/icons-material/LightMode';
import MenuIcon from '@mui/icons-material/Menu';
import PauseIcon from '@mui/icons-material/Pause';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import RateReviewIcon from '@mui/icons-material/RateReview';
import SettingsIcon from '@mui/icons-material/Settings';
import SmartToyIcon from '@mui/icons-material/SmartToy';
import TerminalIcon from '@mui/icons-material/Terminal';
import type { NavSection, ThemeModeSetting } from '../types/v2.ts';
import { NAV_ITEMS, UI_TEXT } from '../i18n/ja.ts';

export const DRAWER_WIDTH = 216;

interface AppShellProps {
  activeNav: NavSection;
  onSelectNav: (nav: NavSection) => void;
  globalPaused: boolean;
  onToggleGlobalPause: () => void;
  daemonConnected: boolean;
  globalConcurrency: number;
  runningCount: number;
  attentionCount: number;
  pendingReviewCount: number;
  themeMode: ThemeModeSetting;
  onChangeThemeMode: (mode: ThemeModeSetting) => void;
  children: ReactNode;
}

const NAV_ICONS: Record<NavSection, ReactNode> = {
  dashboard: <DashboardIcon fontSize="small" />,
  projects: <FolderIcon fontSize="small" />,
  issues: <AssignmentIcon fontSize="small" />,
  sessions: <TerminalIcon fontSize="small" />,
  agents: <SmartToyIcon fontSize="small" />,
  reviews: <RateReviewIcon fontSize="small" />,
  settings: <SettingsIcon fontSize="small" />,
};

export function AppShell({
  activeNav,
  onSelectNav,
  globalPaused,
  onToggleGlobalPause,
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
  const [themeAnchor, setThemeAnchor] = useState<HTMLElement | null>(null);
  const handleSelectNav = (id: NavSection) => {
    onSelectNav(id);
    if (!isDesktop) {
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

  const themeIcon =
    themeMode === 'dark' ? (
      <DarkModeIcon fontSize="small" />
    ) : themeMode === 'light' ? (
      <LightModeIcon fontSize="small" />
    ) : (
      <BrightnessAutoIcon fontSize="small" />
    );

  const drawerWidth = isDesktop && desktopOpen ? DRAWER_WIDTH : 0;

  const drawerContent = (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        bgcolor: 'background.paper',
      }}
    >
      <Toolbar variant="dense" sx={{ minHeight: 56, px: 2, justifyContent: 'space-between' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
          <Typography variant="subtitle1" noWrap sx={{ fontWeight: 700 }}>
            {UI_TEXT.appName}
          </Typography>
        </Box>
        {isDesktop && (
          <Tooltip title="サイドバーを閉じる">
            <IconButton
              size="small"
              aria-label="サイドバーを閉じる"
              onClick={() => setDesktopOpen(false)}
            >
              <ChevronLeftIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </Toolbar>
      <Divider />
      <List component="nav" aria-label="メインナビゲーション" sx={{ px: 1, py: 1, flexGrow: 1 }}>
        {NAV_ITEMS.map((item) => {
          const count = badgeForNav(item.id);
          const selected = activeNav === item.id;
          return (
            <ListItemButton
              key={item.id}
              selected={selected}
              aria-current={selected ? 'page' : undefined}
              onClick={() => handleSelectNav(item.id)}
              sx={{
                borderRadius: 1,
                mb: 0.25,
                py: 0.75,
                px: 1.25,
              }}
            >
              <ListItemIcon sx={{ minWidth: 34, color: selected ? 'primary.main' : 'text.secondary' }}>
                {count > 0 ? (
                  <Badge badgeContent={count} color={item.id === 'sessions' ? 'primary' : 'warning'} max={99}>
                    {NAV_ICONS[item.id]}
                  </Badge>
                ) : (
                  NAV_ICONS[item.id]
                )}
              </ListItemIcon>
              <ListItemText
                primary={item.label}
                slotProps={{
                  primary: {
                    variant: 'body2',
                    sx: { fontWeight: selected ? 600 : 500 },
                    noWrap: true,
                  },
                }}
              />
            </ListItemButton>
          );
        })}
      </List>
      <Divider />
      <Box sx={{ p: 1.5 }}>
        <Typography variant="caption" color="text.secondary" component="div">
          デモ環境
        </Typography>
        <Typography variant="caption" color="text.secondary" component="div">
          接続状態　 {daemonConnected ? '接続済み' : '未接続'}
        </Typography>
        <Typography variant="caption" color="text.secondary" component="div">
          同時実行　 {runningCount} / {globalConcurrency}件
        </Typography>
      </Box>
    </Box>
  );

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default', overflowX: 'clip' }}>
      <AppBar
        position="fixed"
        sx={{
          zIndex: (t) => t.zIndex.drawer + 1,
          width: { md: `calc(100% - ${drawerWidth}px)` },
          ml: { md: `${drawerWidth}px` },
        }}
      >
        <Toolbar variant="dense" sx={{ minHeight: 56, gap: 1, px: { xs: 1, sm: 2 } }}>
          {(!isDesktop || !desktopOpen) && (
            <Tooltip title="メニューを開く">
              <IconButton
                color="inherit"
                edge="start"
                aria-label="ナビゲーションを開く"
                onClick={() => (isDesktop ? setDesktopOpen(true) : setMobileOpen((prev) => !prev))}
                sx={{ mr: 0.5 }}
              >
                <MenuIcon />
              </IconButton>
            </Tooltip>
          )}
          {(!isDesktop || !desktopOpen) && (
            <Typography variant="subtitle1" component="div" sx={{ fontWeight: 600, minWidth: 0, lineHeight: 1.2 }}>
              {UI_TEXT.appName}
            </Typography>
          )}

          <Chip
            label={
              !daemonConnected
                ? '未接続'
                : globalPaused
                  ? UI_TEXT.pausedState
                  : UI_TEXT.activeState
            }
            size="small"
            sx={{
              display: { xs: 'none', sm: 'inline-flex' },
              bgcolor: !daemonConnected
                ? 'rgba(211, 47, 47, 0.45)'
                : globalPaused
                  ? 'rgba(255, 193, 7, 0.25)'
                  : 'rgba(255, 255, 255, 0.14)',
              color: '#FFFFFF',
              height: 22,
            }}
          />

          <Box sx={{ flexGrow: 1 }} />

          <Tooltip
            title={
              globalPaused
                ? '新規実行を再開します'
                : '新規実行を一時停止します。実行中のセッションは継続します'
            }
          >
            <Button
              variant="outlined"
              size="small"
              color="inherit"
              aria-label={globalPaused ? UI_TEXT.globalResume : UI_TEXT.globalPause}
              startIcon={globalPaused ? <PlayArrowIcon /> : <PauseIcon />}
              onClick={onToggleGlobalPause}
              sx={{
                borderColor: 'rgba(255, 255, 255, 0.45)',
                whiteSpace: 'nowrap',
                flexShrink: 0,
                px: { xs: 1, sm: 1.5 },
              }}
            >
              <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
                全体を
              </Box>
              {globalPaused ? '再開' : '一時停止'}
            </Button>
          </Tooltip>

          <Tooltip title="テーマを切り替える">
            <IconButton
              color="inherit"
              aria-label="テーマを切り替える"
              onClick={(e) => setThemeAnchor(e.currentTarget)}
            >
              {themeIcon}
            </IconButton>
          </Tooltip>
          <Menu
            anchorEl={themeAnchor}
            open={Boolean(themeAnchor)}
            onClose={() => setThemeAnchor(null)}
          >
            <MenuItem selected={themeMode === 'system'} onClick={() => handleSelectTheme('system')}>
              システムに合わせる
            </MenuItem>
            <MenuItem selected={themeMode === 'light'} onClick={() => handleSelectTheme('light')}>
              ライト
            </MenuItem>
            <MenuItem selected={themeMode === 'dark'} onClick={() => handleSelectTheme('dark')}>
              ダーク
            </MenuItem>
          </Menu>

          <Tooltip title="設定を開く">
            <IconButton
              color="inherit"
              aria-label="設定を開く"
              onClick={() => handleSelectNav('settings')}
            >
              <SettingsIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Toolbar>
      </AppBar>

      <Box sx={{ width: { md: drawerWidth }, flexShrink: { md: 0 } }}>
        {isDesktop ? (
          <Drawer
            variant="persistent"
            open={desktopOpen}
            sx={{
              '& .MuiDrawer-paper': {
                width: DRAWER_WIDTH,
                boxSizing: 'border-box',
                borderRight: 1,
                borderColor: 'divider',
              },
            }}
          >
            {drawerContent}
          </Drawer>
        ) : (
          <Drawer
            variant="temporary"
            open={mobileOpen}
            onClose={() => setMobileOpen(false)}
            ModalProps={{ keepMounted: true }}
            sx={{
              '& .MuiDrawer-paper': {
                width: DRAWER_WIDTH,
                boxSizing: 'border-box',
              },
            }}
          >
            {drawerContent}
          </Drawer>
        )}
      </Box>

      <Box
        component="main"
        sx={{
          flexGrow: 1,
          minWidth: 0,
          width: { xs: '100%', md: `calc(100% - ${drawerWidth}px)` },
          pt: '56px',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <Box sx={{ p: { xs: 1.5, sm: 2, md: 2.5 }, maxWidth: 1480, width: '100%', mx: 'auto' }}>
          <Alert
            severity="info"
            variant="outlined"
            sx={{
              mb: 1.5,
              py: 0.25,
              px: 1.5,
              alignItems: 'center',
              '& .MuiAlert-message': { py: 0.5, fontSize: '0.8rem' },
            }}
          >
            {UI_TEXT.demoBanner}
          </Alert>
          {!daemonConnected && (
            <Alert
              severity="error"
              variant="filled"
              sx={{
                mb: 1.5,
                py: 0.25,
                px: 1.5,
                '& .MuiAlert-message': { py: 0.5, fontSize: '0.8rem' },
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
