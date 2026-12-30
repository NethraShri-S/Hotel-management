const { chromium } = require('playwright');
const fs = require('fs');

// --- CONFIGURATION ---
const START_URL = 'https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/home.html?hotel_id=4690834&lang=xu&ses=d08105be7ac6f6605657102899f6f539'; // <-- Replace with your hotel homepage URL
const OUTPUT_FILE = 'booking_room_details.json';

async function main() {
    // 1. Open existing browser profile (keeps your login session)
    const context = await chromium.launchPersistentContext(
        './booking-browser-profile',
        {
            headless: false
        }
    );

    const page = context.pages()[0] || await context.newPage();

    try {
        // 2. Open your hotel homepage
        console.log('Opening URL:', START_URL);
        await page.goto(START_URL, {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        await page.locator('body').waitFor({ state: 'visible', timeout: 30000 });
        await page.waitForTimeout(3000);

        console.log('Homepage loaded:', await page.title());

        // 3. Click "Property" anywhere visible on the page
        console.log('Clicking "Property"...');
        // Debug: print all visible navigation/clickable texts containing "Property"
        const matches = await page.getByText(/Property/i).allInnerTexts();
        console.log('Elements containing "Property":', matches.filter(Boolean).slice(0, 10));

        const propertyMenu = page.getByText(/Property/i, { exact: false }).first();

        await propertyMenu.waitFor({ state: 'visible', timeout: 15000 });
        await propertyMenu.click();

        // Wait a moment for the dropdown/submenu to open
        await page.waitForTimeout(1000);

        // 4. Click "Room details" under Property
        console.log('Clicking "Room details"...');
        const roomDetailsLink = page.getByText(/Room details/i).first();

        await roomDetailsLink.waitFor({ state: 'visible', timeout: 15000 });
        await roomDetailsLink.click();

        // 5. Wait for the Room Details page to finish loading
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(4000); // Allow dynamic content to render

        console.log('Room details page loaded:', await page.title());
        console.log('Current URL:', page.url());

        // 6. Extract information grouped by each Room Heading
        const roomPageData = await page.evaluate(() => {
            const isVisible = (el) => el.offsetWidth > 0 || el.offsetHeight > 0;
            const mainContent = document.querySelector('main') || document.body;

            // Find all visible headings representing rooms
            const headings = Array.from(
                mainContent.querySelectorAll('h2, h3, h4')
            ).filter(isVisible);

            // Helper: count how many room headings exist inside an element
            const countHeadings = (el) =>
                headings.filter(h => el.contains(h)).length;

            const rooms = headings.map((heading) => {
                const roomName = heading.innerText.trim();

                // Walk up until the *next* parent would contain MORE than 1 room heading.
                // That means 'container' is the largest wrapper that belongs ONLY to this room.
                let container = heading;
                while (
                    container.parentElement &&
                    container.parentElement !== mainContent &&
                    countHeadings(container.parentElement) === 1
                ) {
                    container = container.parentElement;
                }

                // Collect unique, non-empty lines inside that room's full card
                const rawLines = container.innerText
                    .split('\n')
                    .map(line => line.trim())
                    .filter(Boolean);

                const details = [...new Set(rawLines)].filter(
                    line => line.toLowerCase() !== roomName.toLowerCase()
                );

                return {
                    roomName,
                    details
                };
            });

            return {
                ota: 'Booking.com',
                pageTitle: document.title,
                extractedAt: new Date().toISOString(),
                totalRoomsFound: rooms.length,
                rooms
            };
        });
        // 7. Save extracted data as JSON
        fs.writeFileSync(
            OUTPUT_FILE,
            JSON.stringify(roomPageData, null, 2),
            'utf8'
        );

        console.log('\nExtraction successful!');
        console.log('File saved:', OUTPUT_FILE);

    } catch (error) {
        console.error('\nExtraction failed:', error.message);
        console.log('Tip: Check if you are logged in or if the menu label text is slightly different.');
    }

    console.log('\nBrowser remains open. Press Ctrl+C to stop.');
    await new Promise(() => {});
}

main();