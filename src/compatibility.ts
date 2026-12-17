// Delivery Kit package identity.

export const PACKAGE = "@andornaut/delivery-kit";

declare const __DK_VERSION__: string;
/** The delivery-kit version the build embedded; source runs report "0.0.0-source". */
export const VERSION = typeof __DK_VERSION__ === "string" ? __DK_VERSION__ : "0.0.0-source";
