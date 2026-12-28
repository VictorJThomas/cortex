"use client";

import { Dialog as DialogPrimitive } from "radix-ui";
import { createContext, useContext, type ComponentProps, type RefObject } from "react";
import { OverlayBody, OverlayClose, OverlayFooter, OverlayHeader } from "../dialog/parts";
import { cn } from "../lib/cn";
import { useReturnFocus } from "../lib/use-return-focus";

const ModalContext = createContext(true);

/** `modal={false}` keeps the page usable beside the panel, for detail views. */
export function Drawer({ modal = true, ...props }: ComponentProps<typeof DialogPrimitive.Root>) {
  return (
    <ModalContext value={modal}>
      <DialogPrimitive.Root modal={modal} {...props} />
    </ModalContext>
  );
}
export const DrawerTrigger = DialogPrimitive.Trigger;
export const DrawerClose = DialogPrimitive.Close;
export const DrawerBody = OverlayBody;
export const DrawerFooter = OverlayFooter;

const sides = {
  right: "inset-y-0 right-0 w-[min(28rem,100vw)] border-l",
  left: "inset-y-0 left-0 w-[min(28rem,100vw)] border-r",
  bottom: "inset-x-0 bottom-0 max-h-[85dvh] rounded-t-overlay border-t",
} as const;
const mobileBottom =
  "max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-auto max-sm:h-auto max-sm:max-h-[85dvh] max-sm:w-full max-sm:rounded-t-overlay max-sm:border-x-0 max-sm:border-b-0 max-sm:border-t";

export interface DrawerContentProps extends Omit<ComponentProps<typeof DialogPrimitive.Content>, "title"> {
  /** Required: it is the panel's accessible name. */
  title: string;
  description?: string | undefined;
  side?: keyof typeof sides;
  /** Left and right panels become a bottom sheet below the sm breakpoint. */
  bottomOnMobile?: boolean;
  container?: HTMLElement | null | undefined;
  initialFocus?: RefObject<HTMLElement | null>;
}

export function DrawerContent({
  title, description, side = "right", bottomOnMobile = true, container, initialFocus, className, children,
  onOpenAutoFocus, onCloseAutoFocus, onInteractOutside, ...props
}: DrawerContentProps) {
  const focus = useReturnFocus();
  const modal = useContext(ModalContext);
  const sheet = bottomOnMobile && side !== "bottom";
  return (
    <DialogPrimitive.Portal container={container}>
      {modal && <DialogPrimitive.Overlay data-motion="fade" className="fixed inset-0 z-40 bg-scrim" />}
      <DialogPrimitive.Content
        data-motion="slide"
        data-side={side}
        data-bottom-mobile={sheet ? "" : undefined}
        {...(description ? {} : { "aria-describedby": undefined })}
        onOpenAutoFocus={(event) => {
          focus.remember();
          if (initialFocus?.current) {
            event.preventDefault();
            initialFocus.current.focus();
          }
          onOpenAutoFocus?.(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          focus.restore(event);
        }}
        onInteractOutside={(event) => {
          // A non-modal panel stays open while the user works in the page.
          if (!modal) event.preventDefault();
          onInteractOutside?.(event);
        }}
        className={cn(
          // design-lint-allow focus-removed: panel content is only a programmatic focus target, never tabbable
          "fixed z-40 flex flex-col border-subtle bg-overlay-bg text-primary shadow-overlay outline-none",
          sides[side],
          sheet && mobileBottom,
          className,
        )}
        {...props}
      >
        <OverlayHeader title={title} description={description} />
        {children}
        <OverlayClose />
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
