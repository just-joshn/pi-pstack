export const jobKinds = ['custom', 'benny-triage', 'benny-repro'] as const
export type JobKind = (typeof jobKinds)[number]
export type BennyKind = Exclude<JobKind, 'custom'>
export const isJobKind = (value: unknown): value is JobKind => jobKinds.some((kind) => kind === value)

export const bennyRunEnv = 'PSTACK_BENNY_RUN'
export const isBennyRun = () => process.env[bennyRunEnv] === '1'
