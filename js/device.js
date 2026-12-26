// Phones and tablets have far less memory for a page, so Seam keeps less loaded there.
export const PHONE = /iPhone|iPad|iPod|Android/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
