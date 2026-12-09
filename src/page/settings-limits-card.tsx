import type { ThreadLimits } from '../limits/store.js'


type LimitPair = NonNullable<ThreadLimits['machine']>

export interface LimitsDraft {
  machineThreads: string
  machineHourly: string
  machineLoad: string
  machineAdmitLoad: string
  machineAdmitBusy: string
  machineMinFreeGb: string
  totalThreads: string
  totalHourly: string
  /** docketship#3451: `total.parkAfterMinutes`. */
  parkAfter: string
}

const numText = (n: number | undefined): string => (n === undefined ? '' : String(n))

export const toLimitsDraft = (l: ThreadLimits): LimitsDraft => ({
  machineThreads: numText(l.machine?.maxThreads),
  machineHourly: numText(l.machine?.autostartsPerHour),
  machineLoad: numText(l.machine?.maxLoad),
  machineAdmitLoad: numText(l.machine?.admitLoadPerCore),
  machineAdmitBusy: numText(l.machine?.admitCpuBusy),
  machineMinFreeGb: numText(l.machine?.minFreeMemoryGb),
  totalThreads: numText(l.total?.maxThreads),
  totalHourly: numText(l.total?.autostartsPerHour),
  parkAfter: numText(l.total?.parkAfterMinutes),
})

/** A blank field is left out of the payload; the bridge reads a missing number as no limit, except this machine's hourly rate, which reads as its default (#1073). */
export const fromLimitsDraft = (d: LimitsDraft): ThreadLimits => {
  const pair = (threads: string, hourly: string): LimitPair => ({
    ...(threads.trim() === '' ? {} : { maxThreads: Number(threads) }),
    ...(hourly.trim() === '' ? {} : { autostartsPerHour: Number(hourly) }),
  })
  const machine = {
    ...pair(d.machineThreads, d.machineHourly),
    ...(d.machineLoad.trim() === '' ? {} : { maxLoad: Number(d.machineLoad) }),
    ...(d.machineAdmitLoad.trim() === '' ? {} : { admitLoadPerCore: Number(d.machineAdmitLoad) }),
    ...(d.machineAdmitBusy.trim() === '' ? {} : { admitCpuBusy: Number(d.machineAdmitBusy) }),
    ...(d.machineMinFreeGb.trim() === '' ? {} : { minFreeMemoryGb: Number(d.machineMinFreeGb) }),
  }
  const total = { ...pair(d.totalThreads, d.totalHourly), ...(d.parkAfter.trim() === '' ? {} : { parkAfterMinutes: Number(d.parkAfter) }) }
  return {
    ...(Object.keys(machine).length === 0 ? {} : { machine }),
    ...(Object.keys(total).length === 0 ? {} : { total }),
  }
}


/** FRAME-12 (#1726): HH:MM in the viewer's time zone. */
export const clockText = (iso: string): string => {
  const at = new Date(iso)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

