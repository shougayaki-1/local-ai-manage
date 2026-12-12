import Box from '@mui/material/Box';
import type { SxProps, Theme } from '@mui/material/styles';

export interface MaterialSymbolProps {
  name: string;
  filled?: boolean;
  size?: number;
  weight?: number;
  grade?: number;
  opticalSize?: number;
  label?: string;
  sx?: SxProps<Theme>;
}

/**
 * Renders a Material Symbols Rounded variable icon using local bundled font assets.
 */
export function MaterialSymbol({
  name,
  filled = false,
  size = 20,
  weight = 400,
  grade = 0,
  opticalSize = 24,
  label,
  sx,
}: MaterialSymbolProps) {
  return (
    <Box
      component="span"
      className="material-symbols-rounded"
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'img' : undefined}
      sx={[
        {
          fontSize: `${size}px`,
          width: `${size}px`,
          height: `${size}px`,
          lineHeight: 1,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          fontVariationSettings: `'FILL' ${filled ? 1 : 0}, 'wght' ${weight}, 'GRAD' ${grade}, 'opsz' ${opticalSize}`,
        },
        ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
      ]}
    >
      {name}
    </Box>
  );
}
