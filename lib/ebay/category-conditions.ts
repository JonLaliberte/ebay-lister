import { CONDITION_ID_ENUM } from "./publish";

export function categoryConditions(ids: Set<number>) {
  const conditions = [...ids]
    .filter((id) => CONDITION_ID_ENUM[id])
    .map((id) => ({
      value: CONDITION_ID_ENUM[id],
      label:
        id === 2990
          ? "Pre-owned Excellent (2990)"
          : `${CONDITION_ID_ENUM[id].replace(/_/g, " ")} (${id})`,
    }));
  if (ids.has(2990) || ids.has(3010)) {
    const c = conditions.find((c) => c.value === CONDITION_ID_ENUM[3000]);
    if (c) c.label = "Pre-owned Good (3000)";
  }

  return conditions;
}
