import * as React from 'react';
import * as ProgressPrimitive from '@radix-ui/react-progress';
import { cn } from './utils';

// shadcn-style Progress (Phase 2, staged). Track is the border token,
// indicator is white (primary), matching the existing analysis/render
// banner bars (white fill, 4px). Callers that need a different fill
// (the paused analysis banner uses the grey warningStrong token) pass
// indicatorClassName; twMerge lets it win over bg-primary. Do not encode
// a second chromatic colour here.
const Progress = React.forwardRef(({ className, value, indicatorClassName, ...props }, ref) => (
  <ProgressPrimitive.Root
    ref={ref}
    className={cn(
      'relative h-2 w-full overflow-hidden rounded-full bg-secondary',
      className,
    )}
    {...props}
  >
    <ProgressPrimitive.Indicator
      className={cn(
        'h-full w-full flex-1 bg-primary transition-all',
        indicatorClassName,
      )}
      style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
    />
  </ProgressPrimitive.Root>
));
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };
