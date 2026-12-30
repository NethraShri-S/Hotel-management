
const { chromium } = require('playwright');

async function main() {

    const context = await chromium.launchPersistentContext(
        './booking-browser-profile',
        { headless: false }
    );

    const page = context.pages()[0] || await context.newPage();

    // 1. Open hotel
    await page.goto('https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/home.html?hotel_id=4690834&lang=xu&ses=d08105be7ac6f6605657102899f6f539', {
        waitUntil: 'domcontentloaded'
    });

// 1. Locate the actual Property button
const propertyButton = page.locator(
    'li[data-nav-tag="property_details"] button[data-test-id="item-link"]'
);

// 2. Click Property
await propertyButton.waitFor({ state: 'visible' });
await propertyButton.click();

console.log('Property button clicked successfully');

// 3. Wait for the menu to update
await page.waitForTimeout(2000);

// 4. Find visible Room details elements
const roomDetails = page.getByText('Room details', {
    exact: true
});

const count = await roomDetails.count();

console.log('Room details elements found:', count);

let visibleFound = false;

for (let i = 0; i < count; i++) {
    const item = roomDetails.nth(i);

    if (await item.isVisible()) {
        console.log('Visible Room details element found!');
        console.log(
            await item.evaluate(el => el.parentElement.outerHTML)
        );

        visibleFound = true;
    }
}

if (!visibleFound) {
    console.log('Room details is still not visible.');

    console.log(
        'Current page content:',
        (await page.locator('body').innerText()).slice(0, 4000)
    );
}

console.log('Browser remains open.');
await new Promise(() => {});

}

main().catch(console.error);
