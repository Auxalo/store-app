import "server-only";
import type { Db } from "mongodb";
import { can } from "@/auth/permissions";
import { serverEnv } from "@/lib/env";
import { RX_PATIENT_PERMISSION } from "@/lib/rx";
import { chooseActor } from "./actor";
import { requireUser } from "./session";
import type { DeviceAuth } from "./sync/push";

/**
 * Whether the person on a device may see patients on prescriptions (plan §8.5: RX_PATIENT_PERMISSION,
 * owner and manager): the one who unlocked it with their PIN (the signed `sa_actor` cookie), or in
 * a shop without PINs the signed-in account. Anything unproven (no unlock, an unlock that ran out,
 * no session) is "no": the prescriptions then go out without their patients. Never throws.
 */
export async function deviceCanSeePatients(
  db: Db,
  request: Request,
  device: Pick<DeviceAuth, "storeId" | "deviceId">,
): Promise<boolean> {
  try {
    const choice = await chooseActor(db, {
      storeId: device.storeId,
      deviceId: device.deviceId,
      cookieHeader: request.headers.get("cookie"),
      secret: serverEnv().BETTER_AUTH_SECRET,
    });
    if (choice.kind === "pin")
      return can(choice.user.role, RX_PATIENT_PERMISSION);
    if (choice.kind !== "account") return false;
    const user = await requireUser(request);
    return (
      user.storeId === device.storeId && can(user.role, RX_PATIENT_PERMISSION)
    );
  } catch {
    return false;
  }
}
