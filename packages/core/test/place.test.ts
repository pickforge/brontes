import { expect, it } from "vitest";
import { choosePlace, PLACE_TASKS, PLACES } from "../src/index.js";

it("maps every place and task, and leaves the PC to an explicit request", () => {
  const chosen = PLACES.filter((place) => place === "auto" || place === "isolated").map((place) => PLACE_TASKS.map((task) => {
    const { place: used, ...how } = choosePlace(place, task);
    return `${used} ${Object.values(how).join()}`;
  }));
  expect(chosen).toEqual([
    ["isolated browser", "isolated desktop", "phone phone"],
    ["isolated browser", "isolated desktop", "isolated android"],
  ]);
  expect(choosePlace()).toEqual({ place: "isolated", type: "browser" });
  expect(choosePlace("phone")).toEqual({ place: "phone", type: "phone" });
  expect(() => choosePlace("phone", "desktop-app")).toThrow("cannot run a desktop app");
  expect(() => choosePlace("pc", "browser", "https://example.com")).toThrow("url only works");
  expect(choosePlace("auto", "browser", "https://example.com").place).toBe("isolated");
  expect(choosePlace("pc", "browser")).toEqual({ place: "pc", mode: "helium" });
  expect(choosePlace("pc", "desktop-app")).toEqual({ place: "pc", mode: "host" });
});
