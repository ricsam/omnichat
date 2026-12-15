import { expect, test } from "bun:test";
import { findPeople } from "../../frontend/search";

const people = [
  { name: "Ada Lovelace", email: "ada@example.test" },
  { name: "Daniel Okafor", email: "dan@example.test" },
  { name: "Ana Núñez", email: "ana.nunez@example.test" },
  { name: "Jamie Chen", email: "jamie@studio.example" },
];
const names = (query: string) => findPeople(people, query).map((p) => p.name);

test("an empty search lists everyone in directory order", () => {
  expect(names("")).toEqual(people.map((p) => p.name));
  expect(names("   ")).toEqual(people.map((p) => p.name));
});

test("people match by name or email, ignoring case and accents", () => {
  expect(names("JAMIE")).toEqual(["Jamie Chen"]);
  expect(names("nunez")).toEqual(["Ana Núñez"]);
  expect(names("núñez")).toEqual(["Ana Núñez"]);
  expect(names("studio")).toEqual(["Jamie Chen"]);
  expect(names("nobody")).toEqual([]);
});

test("every word must match, and names starting with the query come first", () => {
  expect(names("chen jam")).toEqual(["Jamie Chen"]);
  expect(names("ada dan")).toEqual([]);
  // "an" starts Ana's name and is only inside Daniel's.
  expect(names("an")).toEqual(["Ana Núñez", "Daniel Okafor"]);
  // "o" starts Okafor's surname, so Daniel comes before Ada and Jamie.
  expect(names("o")).toEqual(["Daniel Okafor", "Ada Lovelace", "Jamie Chen"]);
});
