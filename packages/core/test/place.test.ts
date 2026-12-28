import { expect, it } from "vitest";
import { choosePlace, PLACE_TASKS, PLACES } from "../src/index.js";

it("maps every place and task, and leaves the PC to an explicit request", () => {
  const chosen = PLACES.filter((place) => place !== "pc").map((place) => PLACE_TASKS.map((task) => {
    const { place: used, ...how } = choosePlace(place, task);
    return `${used} ${Object.values(how).join()}`;
  }));
  expect(chosen).toEqual([
    ["isolated browser", "isolated desktop", "phone phone"],
    ["phone phone", "phone phone", "phone phone"],
    ["isolated browser", "isolated desktop", "isolated android"],
  ]);
  expect(choosePlace()).toEqual({ place: "isolated", type: "browser" });
  expect(choosePlace("pc", "browser")).toEqual({ place: "pc", mode: "helium" });
  expect(choosePlace("pc", "desktop-app")).toEqual({ place: "pc", mode: "host" });
});
