import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

// shadcn-style class merge helper: clsx for conditional classes,
// tailwind-merge so later Tailwind utilities win over earlier ones.
export function cn(...inputs) {
  return twMerge(clsx(inputs));
}
