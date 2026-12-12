import { Badge } from "./badge";
import { type PoStatus, STATUS_LABEL } from "../shared/inventory";

// A purchase order's status as a pill, in the words STATUS_LABEL gives it.
export function StatusBadge({ status }: { status: PoStatus }) {
  return <Badge kind={status}>{STATUS_LABEL[status]}</Badge>;
}
