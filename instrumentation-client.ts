import { initBotId } from "botid/client/core";

initBotId({
  protect: [
    { path: "/", method: "POST", advancedOptions: { checkLevel: "basic" } },
    { path: "/book", method: "POST", advancedOptions: { checkLevel: "basic" } },
  ],
});
