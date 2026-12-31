import { QueryClient } from '@tanstack/react-query'
import { isUnitNotFound } from '../api/contract.js'

// App-wide query defaults: one retry, except for a unit the person can't see,
// where the answer won't change.
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: (failures, error) => failures < 1 && !isUnitNotFound(error),
      },
    },
  })
}
