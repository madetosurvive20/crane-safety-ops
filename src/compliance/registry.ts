import type { AdapterRegistry, ComplianceAdapter } from './adapter.ts'
import { briefingAttendanceAdapter } from './adapters/briefing-attendance.ts'
import { certificationCardAdapter } from './adapters/certification-card.ts'
import { oshaRecordkeepingAdapter } from './adapters/osha-recordkeeping.ts'
import { certificationFileAdapter } from './adapters/certification-file.ts'
import { trainingRecordsAdapter } from './adapters/training-records.ts'
import { recordsExportAdapter } from './adapters/records-export.ts'
import { equipmentFileAdapter } from './adapters/equipment-file.ts'

/** Every compliance adapter the platform ships. A vertical's file picks from these by id. */
const all: ComplianceAdapter[] = [
  oshaRecordkeepingAdapter,
  trainingRecordsAdapter,
  recordsExportAdapter,
  briefingAttendanceAdapter,
  certificationFileAdapter,
  certificationCardAdapter,
  equipmentFileAdapter,
]
export const ADAPTERS: AdapterRegistry = new Map(all.map((a) => [a.id, a]))
