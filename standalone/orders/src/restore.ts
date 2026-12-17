import { importState, verifyHandoff } from './import-state.ts'
import { keeper, gasBudget } from './target.ts'

process.umask(0o077)
try {
  if (process.argv.length !== 4) throw Error('Expected source and destination')
  const counts = importState(process.argv[2], process.argv[3], keeper, BigInt(gasBudget))
  verifyHandoff(process.argv[3], keeper)
  console.log('Reopened verified order snapshot', counts)
} catch {
  console.error('Order snapshot restore rejected')
  process.exitCode = 1
}
