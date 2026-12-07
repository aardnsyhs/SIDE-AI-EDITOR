import * as React from 'react';
import * as SliderPrimitive from '@radix-ui/react-slider';
import { cn } from './utils';

// shadcn-style Slider (Phase 2, staged). Track and range stay monochrome
// (white range, matching the old input[type=range] accentColor); the thumb
// is white with a sky focus ring via the --ring token. No sky fill.
// Wiring note: Radix puts role="slider" on the Thumb, not the Root, so an
// aria-label passed to <Slider> is forwarded to the Thumb here; otherwise
// the labelled control would be the unlabelled root span and the thumb
// (the actual keyboard control) would have no accessible name.
const Slider = React.forwardRef(
  ({ className, 'aria-label': ariaLabel, 'aria-labelledby': ariaLabelledBy, ...props }, ref) => (
  <SliderPrimitive.Root
    ref={ref}
    className={cn(
      'relative flex w-full touch-none select-none items-center',
      className,
    )}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledBy}
    {...props}
  >
    <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-secondary">
      <SliderPrimitive.Range className="absolute h-full bg-primary" />
    </SliderPrimitive.Track>
    <SliderPrimitive.Thumb
      className="block h-4 w-4 rounded-full border border-primary bg-background shadow transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    />
  </SliderPrimitive.Root>
  ),
);
Slider.displayName = SliderPrimitive.Root.displayName;

export { Slider };
