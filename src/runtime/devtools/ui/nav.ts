// Where the tab is, so one view can open another at the right place.

import { ref } from 'vue'

export type View = 'Operations' | 'Activity' | 'Queue' | 'Tables'

export const view = ref<View>('Operations')
/** Picked in Operations. */
export const operation = ref<string>()
/** Picked in Tables. */
export const table = ref<string>()

export function openTable(name: string) {
  table.value = name
  view.value = 'Tables'
}
