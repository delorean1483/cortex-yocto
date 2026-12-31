import { QueryClient } from '@tanstack/react-query'
import { isUnitNotFound } from '../api/contract.js'

// App-wide query defaults: one retry, except for a unit the person can't see,
// where the answer won't change. Changes are sent at once or fail: one held back
// until the browser is online again could start an APU nobody expects.
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: (failures, error) => failures < 1 && !isUnitNotFound(error),
      },
      mutations: { networkMode: 'always' },
    },
  })
}
