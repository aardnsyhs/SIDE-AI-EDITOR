import React from 'react'; import * as P from '@radix-ui/react-toggle-group'; import {cn} from './utils'; import {toggleVariants} from './toggle';
const Ctx=React.createContext({size:'default',variant:'default'});
const ToggleGroup=React.forwardRef(({className,variant,size,children,...p},r)=><P.Root ref={r} className={cn('flex items-center justify-center gap-1',className)} {...p}><Ctx.Provider value={{variant,size}}>{children}</Ctx.Provider></P.Root>); ToggleGroup.displayName=P.Root.displayName;
const ToggleGroupItem=React.forwardRef(({className,children,variant,size,...p},r)=>{const c=React.useContext(Ctx);return <P.Item ref={r} className={cn(toggleVariants({variant:c.variant||variant,size:c.size||size}),className)} {...p}>{children}</P.Item>}); ToggleGroupItem.displayName=P.Item.displayName;
export {ToggleGroup,ToggleGroupItem};
