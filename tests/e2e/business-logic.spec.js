import { test, expect, request } from "playwright/test";
const baseURL = "http://127.0.0.1:4179";
const hostHeaders = { "x-forwarded-host": "topavto.test", origin: baseURL };
const owner = { phone: "+79990000008", password: "browser-admin-password-123" };
const manager = { phone: "+79990000010", password: "browser-manager-password-123" };
const platform = { phone: "+79990000009", password: "platform-operator-password-123" };
async function apiContext(portal = "customer") {
  return request.newContext({ baseURL, extraHTTPHeaders: {
    ...hostHeaders,
    ...(portal === "staff" ? { "x-topavto-portal": "staff" } : {})
  }});
}
async function login(context, credentials, tenant = "topavto") {
  const response = await context.post("/api/auth/login", { headers: { "x-topavto-tenant": tenant }, data: { ...credentials, remember: true } });
  expect(response.status(), "phone/password login").toBe(200);
  return response.json();
}
function dateAfter(days) { const date = new Date(); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); }

test("owner and manager have equivalent tenant admin access; tenant selection never grants membership", async () => {
  const ownerApi = await apiContext("staff"), managerApi = await apiContext("staff");
  try {
    await login(ownerApi, owner);
    await login(managerApi, manager);
    for (const endpoint of ["/api/admin/session", "/api/admin/bookings", "/api/admin/cars", "/api/business/workspace"]) {
      expect((await ownerApi.get(endpoint, { headers: { "x-topavto-tenant": "topavto" } })).status(), `owner ${endpoint}`).toBe(200);
      expect((await managerApi.get(endpoint, { headers: { "x-topavto-tenant": "topavto" } })).status(), `manager ${endpoint}`).toBe(200);
    }
    const topCars = await managerApi.get("/api/admin/cars", { headers: { "x-topavto-tenant": "topavto" } });
    expect((await topCars.json()).cars.some(car => car.name === "Second Tenant Exclusive Car")).toBe(false);
    const secondWorkspace = await managerApi.get("/api/business/workspace", { headers: { "x-topavto-tenant": "second-rental" } });
    expect(secondWorkspace.status()).toBe(200);
    expect((await secondWorkspace.json()).organization.slug).toBe("second-rental");
    const secondCars = await managerApi.get("/api/admin/cars", { headers: { "x-topavto-tenant": "second-rental" } });
    expect((await secondCars.json()).cars.map(car => car.name)).toContain("Second Tenant Exclusive Car");
    expect((await ownerApi.get("/api/business/workspace", { headers: { "x-topavto-tenant": "second-rental" } })).status()).toBe(403);
    expect((await ownerApi.get("/api/admin/documents/1/file", { headers: { "x-topavto-tenant": "second-rental" } })).status()).toBe(403);
  } finally { await ownerApi.dispose(); await managerApi.dispose(); }
});

test("booking stays pending until passport and driver license are approved", async () => {
  const customerApi = await apiContext(), managerApi = await apiContext("staff");
  try {
    const customer = { phone: "+79991112244", password: "customer-e2e-password-123" };
    expect((await customerApi.post("/api/auth/register", { data: { name: "Document Flow Customer", ...customer } })).status()).toBe(201);
    const car = (await (await customerApi.get("/api/cars")).json()).cars[0];
    const created = await customerApi.post("/api/bookings", { data: {
      carId: car.id, startDate: dateAfter(60), endDate: dateAfter(64),
      customerName: "Document Flow Customer", customerPhone: customer.phone
    }});
    expect(created.status()).toBe(201);
    const booking = (await created.json()).booking;
    expect(booking.status).toBe("confirmed");
    expect(booking.reviewStatus).toBe("pending");
    await login(managerApi, manager);
    const blocked = await managerApi.patch(`/api/admin/bookings/${booking.id}/status`, {
      headers: { "x-topavto-tenant": "topavto" }, data: { status: "confirmed" }
    });
    expect(blocked.status()).toBe(409);
    expect((await blocked.json()).missingDocuments.sort()).toEqual(["driver_license", "passport"]);
    for (const documentType of ["passport", "driver_license"]) {
      const uploaded = await customerApi.post(`/api/bookings/${booking.id}/documents`, { multipart: {
        documentType, document: { name: `${documentType}.pdf`, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\nTopAvto E2E test document\n%%EOF") }
      }});
      expect(uploaded.status(), `${documentType} upload`).toBe(201);
    }
    const documentList = await managerApi.get("/api/admin/documents", { headers: { "x-topavto-tenant": "topavto" } });
    const docs = (await documentList.json()).documents.filter(doc => doc.bookingId === booking.id);
    expect(docs.map(doc => doc.documentType).sort()).toEqual(["driver_license", "passport"]);
    for (const doc of docs) {
      expect((await managerApi.get(`/api/admin/documents/${doc.id}/file`, { headers: { "x-topavto-tenant": "topavto" } })).status()).toBe(200);
      expect((await managerApi.patch(`/api/admin/documents/${doc.id}/review`, {
        headers: { "x-topavto-tenant": "topavto" }, data: { status: "approved", note: "E2E approval" }
      })).status()).toBe(200);
    }
    expect((await managerApi.get(`/api/admin/documents/${docs[0].id}/file`, { headers: { "x-topavto-tenant": "second-rental" } })).status()).toBe(404);
    const confirmed = await managerApi.patch(`/api/admin/bookings/${booking.id}/status`, {
      headers: { "x-topavto-tenant": "topavto" }, data: { status: "confirmed" }
    });
    expect(confirmed.status()).toBe(200);
    expect((await confirmed.json()).reviewStatus).toBe("approved");
  } finally { await customerApi.dispose(); await managerApi.dispose(); }
});

test("rental duration uses fixed 7–13 and 14+ day base rates", async ({}, testInfo) => {
  const managerApi = await apiContext("staff"), customerApi = await apiContext();
  try {
    await login(managerApi, manager);
    const carResponse = await managerApi.post("/api/admin/cars", { headers: { "x-topavto-tenant": "topavto" }, data: {
      name: "E2E Tiered Rate Car", year: 2025, class: "Test", pricePerDay: 2500,
      price7To13: 2100, price14Plus: 1800, transmission: "Automatic", fuel: "Petrol",
      seats: 5, imageUrl: "https://example.test/tiered-car.jpg", active: true
    }});
    expect(carResponse.status()).toBe(201);
    const carId = (await carResponse.json()).car.id;
    const customer = { phone: "+79991112240", password: "customer-e2e-password-124" };
    expect((await customerApi.post("/api/auth/register", { data: { name: "Tiered Rate Customer", ...customer } })).status()).toBe(201);
    const short = await customerApi.post("/api/bookings", { data: {
      carId, startDate: dateAfter(150), endDate: dateAfter(157),
      customerName: "Tiered Rate Customer", customerPhone: customer.phone
    }});
    expect(short.status()).toBe(201);
    const shortBooking = (await short.json()).booking;
    expect(shortBooking.days).toBe(7);
    expect(shortBooking.pricePerDay).toBe(2100);
    expect(shortBooking.totalPrice).toBe(14700);
    const released = await customerApi.patch("/api/bookings/" + shortBooking.id + "/cancel");
    expect(released.status()).toBe(200);
    const long = await customerApi.post("/api/bookings", { data: {
      carId, startDate: dateAfter(170), endDate: dateAfter(184),
      customerName: "Tiered Rate Customer", customerPhone: customer.phone
    }});
    expect(long.status()).toBe(201);
    const longBooking = (await long.json()).booking;
    expect(longBooking.days).toBe(14);
    expect(longBooking.pricePerDay).toBe(1800);
    expect(longBooking.totalPrice).toBe(25200);
  } finally { await managerApi.dispose(); await customerApi.dispose(); }
});

test("platform plan validation rejects unsupported plan codes", async () => {
  const platformApi = await apiContext();
  try {
    expect((await platformApi.post("/api/platform/auth/login", { data: platform })).status()).toBe(200);
    expect((await platformApi.patch("/api/platform/tenants/1/plan", { headers: { origin: "" }, data: { planCode: "starter" } })).status()).toBe(403);
    expect((await platformApi.get("/api/admin/session")).status()).toBe(401);
    expect((await platformApi.patch("/api/platform/tenants/1/plan", { data: { planCode: "enterprise" } })).status()).toBe(400);
  } finally { await platformApi.dispose(); }
});
