import { assertCloudTestAllowed } from "../../src/lib/firebase/test-guard";

/** Every real-cloud run starts here: aborts unless system/cloudTest exists and system/live does not. */
export default async function setup() {
  await assertCloudTestAllowed();
}
