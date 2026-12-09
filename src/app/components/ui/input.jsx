import * as React from 'react';
import { cn } from './utils';

// shadcn-style Input (Phase 2, staged). No Radix dependency. Border and
// focus ring come from the existing tokens (--input / --ring, sky). First
// genuine uses: the subtitle editor's timing/text fields in
// SubtitleEditorPanel.jsx and the notes textarea companion (textarea stays
// a native element; only single-line text/number inputs migrate).
const Input = React.forwardRef(({ className, type, ...props }, ref) => (
  <input
    type={type}
    className={cn(
      'flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm text-foreground shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    ref={ref}
    {...props}
  />
));
Input.displayName = 'Input';

export { Input };
