import React from 'react'; import {cva} from 'class-variance-authority'; import {cn} from './utils';
const v=cva('relative w-full rounded-lg border px-4 py-3 text-sm [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg+div]:translate-y-[-3px] [&:has(svg)]:pl-11',{variants:{variant:{default:'bg-background text-foreground',destructive:'border-red-500/50 text-red-400 [&>svg]:text-red-400'}},defaultVariants:{variant:'default'}});
const Alert=React.forwardRef(({className,variant,...p},r)=><div ref={r} role='alert' className={cn(v({variant}),className)} {...p}/>); Alert.displayName='Alert';
const AlertTitle=React.forwardRef(({className,...p},r)=><h5 ref={r} className={cn('mb-1 font-medium leading-none tracking-tight',className)} {...p}/>); AlertTitle.displayName='AlertTitle';
const AlertDescription=React.forwardRef(({className,...p},r)=><div ref={r} className={cn('text-sm [&_p]:leading-relaxed',className)} {...p}/>); AlertDescription.displayName='AlertDescription';
export {Alert,AlertTitle,AlertDescription};
