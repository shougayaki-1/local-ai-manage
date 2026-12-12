import type { ReactNode } from 'react';
import { Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow } from '@mui/material';

export function WorkTable({ label, columns, children, empty }: {
  label: string;
  columns: string[];
  children: ReactNode;
  empty?: boolean;
}) {
  return (
    <TableContainer component={Paper} variant="outlined" sx={{ width: "100%", minWidth: 0 }} tabIndex={0} role="region" aria-label={label}>
      <Table size="small" aria-label={label} sx={{ minWidth: "100%", '& td': { whiteSpace: 'nowrap' } }}>
        <TableHead sx={{ bgcolor: 'action.hover' }}>
          <TableRow>{columns.map(column => <TableCell key={column} scope="col">{column}</TableCell>)}</TableRow>
        </TableHead>
        <TableBody>
          {children}
          {empty && <TableRow><TableCell colSpan={columns.length}>該当する項目はありません</TableCell></TableRow>}
        </TableBody>
      </Table>
    </TableContainer>
  );
}
