import type { ReactNode } from 'react';
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, useMediaQuery } from '@mui/material';
import { useTheme } from '@mui/material/styles';

export function DetailDialog({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  const mobile = useMediaQuery(theme.breakpoints.down('sm'));
  return (
    <Dialog open fullScreen={mobile} fullWidth maxWidth="md" onClose={onClose} aria-labelledby="detail-title">
      <DialogTitle id="detail-title" sx={{ overflowWrap: 'anywhere' }}>{title}</DialogTitle>
      <DialogContent dividers>{children}</DialogContent>
      <DialogActions><Button autoFocus onClick={onClose}>閉じる</Button></DialogActions>
    </Dialog>
  );
}
