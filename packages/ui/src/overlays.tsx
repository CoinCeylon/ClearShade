"use client";

import { AlertDialog as AD, Dialog as DG, DropdownMenu as DM, Tabs as TB, Tooltip as TT } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "./cn.js";

/* Radix behaviour (focus traps, keyboard, ARIA) with ClearShade surfaces. Content mounts in a portal
   on the client only, so no inline style attribute reaches server HTML and the strict CSP holds. */

const surface = "panel panel-glass z-50 text-foam shadow-[0_18px_50px_-12px_rgb(0_8_16/0.8)]";

/* Tooltip */

export const TooltipProvider = TT.Provider;
export const Tooltip = TT.Root;
export const TooltipTrigger = TT.Trigger;

export function TooltipContent({ className, sideOffset = 6, ...props }: ComponentProps<typeof TT.Content>) {
  return (
    <TT.Portal>
      <TT.Content
        sideOffset={sideOffset}
        className={cn(surface, "max-w-72 rounded-control px-3 py-2 text-sm leading-snug", className)}
        {...props}
      />
    </TT.Portal>
  );
}

/* Dropdown menu */

export const DropdownMenu = DM.Root;
export const DropdownMenuTrigger = DM.Trigger;

export function DropdownMenuContent({
  className,
  sideOffset = 8,
  ...props
}: ComponentProps<typeof DM.Content>) {
  return (
    <DM.Portal>
      <DM.Content sideOffset={sideOffset} className={cn(surface, "min-w-52 p-1.5", className)} {...props} />
    </DM.Portal>
  );
}

export function DropdownMenuItem({ className, ...props }: ComponentProps<typeof DM.Item>) {
  return (
    <DM.Item
      className={cn(
        "flex min-h-9 cursor-pointer items-center gap-2 rounded-control px-3 text-[0.9375rem] outline-none",
        "data-highlighted:bg-deck data-highlighted:text-foam data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof DM.Label>) {
  return <DM.Label className={cn("px-3 py-1.5 text-sm text-mist", className)} {...props} />;
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof DM.Separator>) {
  return <DM.Separator className={cn("my-1.5 h-px bg-swell/50", className)} {...props} />;
}

/* Dialog */

export const Dialog = DG.Root;
export const DialogTrigger = DG.Trigger;
export const DialogClose = DG.Close;

const overlay = "fixed inset-0 z-40 bg-abyss/75 backdrop-blur-sm";
const modal =
  "fixed top-1/2 left-1/2 z-50 w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 p-6 " +
  "max-h-[calc(100dvh-2rem)] overflow-y-auto";

export function DialogContent({
  title,
  description,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof DG.Content>, "title"> & { title: string; description?: ReactNode }) {
  return (
    <DG.Portal>
      <DG.Overlay className={overlay} />
      <DG.Content className={cn(surface, modal, className)} {...props}>
        <DG.Title className="type-title text-2xl">{title}</DG.Title>
        {description ? <DG.Description className="mt-2 text-mist">{description}</DG.Description> : null}
        <div className="mt-5">{children}</div>
      </DG.Content>
    </DG.Portal>
  );
}

/* Alert dialog: for actions that cannot be undone. Escape and the cancel button both back out. */

export const AlertDialog = AD.Root;
export const AlertDialogTrigger = AD.Trigger;
export const AlertDialogCancel = AD.Cancel;
export const AlertDialogAction = AD.Action;

export function AlertDialogContent({
  title,
  description,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof AD.Content>, "title"> & { title: string; description: ReactNode }) {
  return (
    <AD.Portal>
      <AD.Overlay className={overlay} />
      <AD.Content className={cn(surface, modal, className)} {...props}>
        <AD.Title className="type-title text-2xl">{title}</AD.Title>
        <AD.Description className="mt-2 text-mist">{description}</AD.Description>
        <div className="mt-6 flex flex-wrap justify-end gap-3">{children}</div>
      </AD.Content>
    </AD.Portal>
  );
}

/* Tabs */

export const Tabs = TB.Root;
export const TabsContent = TB.Content;

export function TabsList({ className, ...props }: ComponentProps<typeof TB.List>) {
  return <TB.List className={cn("flex gap-1 border-b border-swell/50", className)} {...props} />;
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof TB.Trigger>) {
  return (
    <TB.Trigger
      className={cn(
        "-mb-px min-h-10 border-b-2 border-transparent px-4 text-mist transition-colors hover:text-foam",
        "data-[state=active]:border-accent data-[state=active]:text-foam",
        className,
      )}
      {...props}
    />
  );
}
