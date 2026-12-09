import * as React from 'react';
import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area';
import { cn } from './utils';

// shadcn-style ScrollArea (Phase 2, staged). Visible monochrome
// scrollbar (2026-12-07): Radix hides the native scrollbar by design
// (its injected stylesheet sets scrollbar-width none and
// ::-webkit-scrollbar display none on the viewport), and the default
// type "hover" only mounts the custom thumb while the pointer is over
// the list, so at rest the candidate list and inspector body showed NO
// scrollbar at all. type "always" keeps the thumb mounted, 14px wide
// with a ~10px #737373 thumb (about 4:1 against the #141414 surface)
// so users can see and drag it. No sky, monochrome only. Use for the
// candidate list and the inspector content body, which currently rely
// on plain overflow-y auto. Keep the existing `role="feed"` / aria-labels
// on the wrapped element when wiring.
const ScrollArea = React.forwardRef(({ className, children, type = 'always', ...props }, ref) => (
  <ScrollAreaPrimitive.Root
    ref={ref}
    type={type}
    className={cn('relative overflow-hidden', className)}
    {...props}
  >
    <ScrollAreaPrimitive.Viewport className="h-full w-full rounded-[inherit]">
      {children}
    </ScrollAreaPrimitive.Viewport>
    <ScrollBar />
    <ScrollAreaPrimitive.Corner />
  </ScrollAreaPrimitive.Root>
));
ScrollArea.displayName = ScrollAreaPrimitive.Root.displayName;

const ScrollBar = React.forwardRef(
  ({ className, orientation = 'vertical', ...props }, ref) => (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      ref={ref}
      orientation={orientation}
      className={cn(
        'flex touch-none select-none transition-colors',
        orientation === 'vertical' &&
          'h-full w-3.5 border-l border-l-transparent p-[2px]',
        orientation === 'horizontal' &&
          'h-3.5 flex-col border-t border-t-transparent p-[2px]',
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb className="relative flex-1 rounded-full bg-[#737373] hover:bg-[#a3a3a3]" />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  ),
);
ScrollBar.displayName = ScrollAreaPrimitive.ScrollAreaScrollbar.displayName;

export { ScrollArea, ScrollBar };
