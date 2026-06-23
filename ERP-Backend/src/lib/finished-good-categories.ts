/** Allowed categories for items with item_type = finished_good (catalog / reporting). */
export const FINISHED_GOOD_CATEGORIES = [
  'Halogen',
  'HID',
  'LED',
  'Projector',
  'Miniature',
  'Wiper',
  'Relay',
  'Wiring Harness',
  'Horn',
  'Headlight',
  'Lubricant oil',
  'Coolant',
  'Switch',
  'Dashcam',
  'Tire Inflator',
  'Parking Camera',
  'GPS',
  'Android',
  'Ambient Light',
  'Perfume',
] as const

export type FinishedGoodCategory = (typeof FINISHED_GOOD_CATEGORIES)[number]
